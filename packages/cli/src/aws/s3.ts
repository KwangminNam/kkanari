import { createHash, randomBytes } from 'node:crypto'
import { HISTORY_WRITE_MS, limits } from './limits.js'
import { describeS3, explaining } from './errors.js'
import { createReadStream } from 'node:fs'
import { extname } from 'node:path'
import { DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client,
  CopyObjectCommand,
} from '@aws-sdk/client-s3'
import {
  ConflictError,
  ReleaseExistsError,
  type HistoryEntry,
  type LocalFile,
  type ReleaseMeta,
  type ReleaseStorage,
  type RootInfo,
} from '../ports/index.js'

const META_FILE = '_release.json'
const STATE_DIR = '_canary'
const CONCURRENCY = 16

/** 릴리스 폴더는 불변이다. 경로에 버전이 있으니 영원히 캐시해도 된다 */
const IMMUTABLE = 'public, max-age=31536000, immutable'
/**
 * HTML은 보이는 주소(/products)로 브라우저에 캐시된다. 브라우저에는 캐시하지 말라고 하고 CDN만 오래 둔다.
 * (viewer-response 함수도 같은 일을 하지만, 함수가 떨어져 있을 때를 대비해 객체에도 적어 둔다)
 */
const HTML = 'public, max-age=0, s-maxage=31536000'
/**
 * 빠른 롤백을 켠 설치의 HTML. CDN에도 오래 두지 않는다. 롤백할 때 이 파일을 사내 배포의 것으로 덮어쓰는데(restoreEntry),
 * CDN이 옛 파일을 들고 있으면 덮어써도 소용이 없다. 엣지는 요청마다 S3에 바뀌었는지만 묻는다(304).
 * 캐시 정책의 최소 캐시 시간이 0보다 크면 그 시간만큼은 캐시된다 (실측: CachingOptimized의 1초)
 */
const HTML_FAST = 'no-cache'
/** 예전 방식으로 올린 릴리스의 HTML 헤더. 이것이 남아 있으면 덮어써도 CDN이 옛 파일을 준다 */
const OLD_HTML = /s-maxage=\d{4,}/
/** stable 미러는 promote 때마다 덮어쓰는 폴더다. 짧게만 둔다 */

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.pdf': 'application/pdf',
}

export function contentTypeOf(path: string): string {
  return TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

export function cacheControlOf(path: string, fastRollback = false): string {
  return /\.html?$/i.test(path) ? (fastRollback ? HTML_FAST : HTML) : IMMUTABLE
}

function status(e: unknown): number | undefined {
  return (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
}
function isMissing(e: unknown): boolean {
  const name = (e as { name?: string })?.name
  return name === 'NoSuchKey' || name === 'NotFound' || status(e) === 404
}
function isPreconditionFailure(e: unknown): boolean {
  const name = (e as { name?: string })?.name
  return name === 'PreconditionFailed' || name === 'ConditionalRequestConflict' || status(e) === 412 || status(e) === 409
}

async function pool<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T
      await work(item)
    }
  })
  await Promise.all(runners)
}

/**
 * S3. 버킷 루트는 사내 배포의 것이라 **읽기만** 한다. 쓰는 곳은 도구 폴더(`<prefix>/`) 안뿐이다.
 * 지우는 호출은 없다. 이력은 한 건에 파일 하나라서 서로 덮어쓰지 않는다.
 */
export class S3ReleaseStorage implements ReleaseStorage {
  private readonly client: S3Client

  private readonly quick: S3Client

  constructor(
    private readonly bucket: string,
    private readonly prefix: string,
    region: string,
    client?: S3Client,
    /** 사내 배포가 바꾸는 파일. 'spa'는 index.html, 'files'는 나누는 주소들 */
    private readonly rootKeys: string[] = ['index.html'],
    /** 빠른 롤백을 켠 설치. 첫 화면을 CDN에 오래 두지 않게 올린다 */
    private readonly fastRollback = false,
  ) {
    // 응답이 없을 때 오래 붙잡지 않는다. 롤백은 S3 없이도 끝나야 한다
    // 올리다가 거절되면 SDK가 파일마다 영어 경고를 화면에 적는다. 마지막 줄(방문자) 뒤에도 나와서 끈다. 오류는 그대로 던져진다
    const quiet = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined }
    this.client = explaining(client ?? new S3Client({ region, maxAttempts: 2, requestHandler: limits(10_000, 5_000), logger: quiet }), describeS3)
    // 빠른 롤백의 복사는 보조 수단이다. 롤백을 붙잡지 않게 짧게 끊는다
    this.quick = explaining(client ?? new S3Client({ region, maxAttempts: 1, requestHandler: limits(3_000, 2_000) }), describeS3)
  }

  private key(...parts: string[]): string {
    return [this.prefix, ...parts].join('/')
  }

  private async listKeys(prefix: string): Promise<{ key: string; etag: string; lastModified: Date | undefined }[]> {
    const out: { key: string; etag: string; lastModified: Date | undefined }[] = []
    let token: string | undefined
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      )
      for (const o of res.Contents ?? []) {
        if (o.Key) out.push({ key: o.Key, etag: (o.ETag ?? '').replace(/"/g, ''), lastModified: o.LastModified })
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (token)
    return out
  }

  async listFiles(releaseId: string): Promise<{ path: string; md5: string | null }[]> {
    const base = this.key(releaseId) + '/'
    return (await this.listKeys(base))
      .map((o) => ({ path: o.key.slice(base.length), md5: /^[0-9a-f]{32}$/.test(o.etag) ? o.etag : null }))
      .filter((f) => f.path && f.path !== '_release.json')
  }

  private async getJson<T>(key: string): Promise<{ value: T; etag: string } | null> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))
      const text = (await res.Body?.transformToString()) ?? ''
      return { value: JSON.parse(text) as T, etag: res.ETag ?? '' }
    } catch (e) {
      if (isMissing(e)) return null
      throw e
    }
  }

  async upload(
    releaseId: string,
    files: LocalFile[],
    meta: ReleaseMeta,
    opts?: { onProgress?: (done: number, total: number) => void },
  ): Promise<{ uploaded: number; skipped: number }> {
    const existingMeta = await this.getMeta(releaseId)
    if (existingMeta) {
      // 완성된 릴리스는 바꾸지 않는다
      if (existingMeta.digest && existingMeta.digest === meta.digest) return { uploaded: 0, skipped: files.length }
      throw new ReleaseExistsError(releaseId, [])
    }

    // 중단된 업로드를 이어 간다. 단일 요청으로 올린 객체의 ETag는 MD5다
    const base = this.key(releaseId) + '/'
    const have = new Map((await this.listKeys(base)).map((o) => [o.key.slice(base.length), o.etag]))

    // 릴리스 파일은 덮어쓰지 않는다(배포 역할의 IAM 정책도 If-None-Match 없는 쓰기를 거부한다).
    // 이미 있는데 ETag가 다른 파일은 내용을 받아 비교한다. KMS 암호화 버킷은 ETag가 MD5가 아니기 때문이다
    const present = new Set<string>()
    const differing: string[] = []
    await pool(
      files.filter((f) => have.has(f.path)),
      CONCURRENCY,
      async (file) => {
        if (have.get(file.path) === file.md5 || (await this.md5Of(base + file.path)) === file.md5) present.add(file.path)
        else differing.push(file.path)
      },
    )
    if (differing.length) throw new ReleaseExistsError(releaseId, differing.sort())

    let done = 0
    let uploaded = 0
    let skipped = 0
    await pool(files, CONCURRENCY, async (file) => {
      if (present.has(file.path)) {
        skipped++
      } else {
        try {
          await this.client.send(
            new PutObjectCommand({
              Bucket: this.bucket,
              Key: base + file.path,
              Body: createReadStream(file.abs),
              ContentLength: file.size,
              ContentType: contentTypeOf(file.path),
              CacheControl: cacheControlOf(file.path, this.fastRollback),
              IfNoneMatch: '*',
            }),
          )
        } catch (e) {
          // 그새 다른 배포가 같은 경로에 올렸다
          if (isPreconditionFailure(e)) throw new ReleaseExistsError(releaseId, [file.path])
          throw e
        }
        uploaded++
      }
      opts?.onProgress?.(++done, files.length)
    })

    // 마지막에 올려 "업로드가 끝났다"는 표시로 삼는다. 그새 다른 배포가 같은 ID를 끝냈으면 거절된다
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: base + META_FILE,
          Body: JSON.stringify(meta, null, 2),
          ContentType: 'application/json; charset=utf-8',
          CacheControl: 'no-store',
          IfNoneMatch: '*',
        }),
      )
    } catch (e) {
      if (isPreconditionFailure(e)) throw new ReleaseExistsError(releaseId, [])
      throw e
    }
    return { uploaded, skipped }
  }

  private async md5Of(key: string): Promise<string | null> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))
      const bytes = await res.Body?.transformToByteArray()
      return bytes ? createHash('md5').update(bytes).digest('hex') : null
    } catch (e) {
      if (isMissing(e)) return null
      throw e
    }
  }

  async getMeta(releaseId: string): Promise<ReleaseMeta | null> {
    return (await this.getJson<ReleaseMeta>(this.key(releaseId, META_FILE)))?.value ?? null
  }

  async getRoot(): Promise<RootInfo | null> {
    try {
      // 여러 파일이면 하나라도 바뀌었을 때 달라지는 값으로 합친다. 하나라도 없으면 사내 배포가 없는 것이다
      const heads = await Promise.all(this.rootKeys.map((Key) => this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key }))))
      return {
        etag: heads.map((h) => h.ETag ?? '').join('|'),
        modified: Math.max(...heads.map((h) => Math.floor((h.LastModified ?? new Date(0)).getTime() / 1000))),
      }
    } catch (e) {
      if (isMissing(e)) return null
      throw e
    }
  }

  /**
   * 릴리스의 첫 화면을 버킷 루트의 index.html로 덮어쓴다 (빠른 롤백).
   * KVS가 엣지에 퍼지는 동안에도 그 릴리스로 보내진 방문자가 사내 배포의 화면을 받게 한다.
   * 원본의 메타데이터를 그대로 가져온다(MetadataDirective COPY). Content-Encoding을 잃으면 파일이 깨진다.
   * 원본 값은 `<버킷>/index.html` 그대로 쓴다. IAM 정책이 이 글자와 비교한다 (앞에 /를 붙이면 거절된다, 실측)
   */
  async restoreEntry(releaseId: string): Promise<'restored' | 'cached-forever'> {
    const Key = this.key(releaseId, 'index.html')
    const head = await this.quick.send(new HeadObjectCommand({ Bucket: this.bucket, Key }))
    if (OLD_HTML.test(head.CacheControl ?? '')) return 'cached-forever'
    // 태그는 복사하지 않는다. 루트 파일에 태그가 있으면 기본값(COPY)은 태그 권한이 더 필요해 거절된다 (실측)
    await this.quick.send(new CopyObjectCommand({ Bucket: this.bucket, Key, CopySource: `${this.bucket}/index.html`, MetadataDirective: 'COPY', TaggingDirective: 'REPLACE' }))
    return 'restored'
  }

  private get ownerKey(): string {
    return this.key(STATE_DIR, 'owner.json')
  }

  async getOwner(): Promise<string | null> {
    const res = await this.getJson<{ app?: unknown }>(this.ownerKey)
    return res && typeof res.value?.app === 'string' ? res.value.app : null
  }

  async claimOwner(app: string): Promise<void> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.ownerKey,
          Body: JSON.stringify({ app, at: new Date().toISOString() }, null, 2),
          ContentType: 'application/json; charset=utf-8',
          CacheControl: 'no-store',
          IfNoneMatch: '*',
        }),
      )
    } catch (e) {
      if (!isPreconditionFailure(e)) throw e
      const owner = await this.getOwner()
      if (owner !== app) throw new ConflictError(`이미 앱 '${owner ?? '(알 수 없음)'}'이 쓰는 폴더다`)
    }
  }

  private get historyPrefix(): string {
    return this.key(STATE_DIR, 'history') + '/'
  }

  async appendHistory(entry: HistoryEntry): Promise<void> {
    // 이름이 시각순으로 정렬된다. 같은 순간의 두 건이 겹치지 않게 무작위 값을 붙인다
    const name = `${entry.at.replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.json`
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.historyPrefix + name,
        Body: JSON.stringify(entry),
        ContentType: 'application/json; charset=utf-8',
        CacheControl: 'no-store',
        IfNoneMatch: '*',
      }),
      // 상태는 이미 바뀌었다. 이력 때문에 명령이 오래 붙잡히지 않게 한다
      { requestTimeout: HISTORY_WRITE_MS },
    )
  }

  async listHistory(limit: number): Promise<HistoryEntry[]> {
    const keys = (await this.listKeys(this.historyPrefix)).map((o) => o.key).sort().reverse().slice(0, limit)
    return this.readHistory(keys)
  }

  async listHistorySince(since: Date): Promise<HistoryEntry[]> {
    // 파일 이름이 시각으로 시작한다. 이름으로 먼저 거른다
    const from = this.historyPrefix + since.toISOString().replace(/[:.]/g, '-')
    const keys = (await this.listKeys(this.historyPrefix)).map((o) => o.key).filter((k) => k >= from).sort().reverse()
    return this.readHistory(keys)
  }

  async listFolders(): Promise<string[]> {
    const base = this.key() + '/'
    const out: string[] = []
    let token: string | undefined
    do {
      const res = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: base, Delimiter: '/', ContinuationToken: token }))
      for (const p of res.CommonPrefixes ?? []) {
        const name = (p.Prefix ?? '').slice(base.length).replace(/\/$/, '')
        if (name && name !== STATE_DIR) out.push(name)
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (token)
    return out.sort()
  }

  async deleteRelease(releaseId: string): Promise<number> {
    // 빈 ID나 내부 폴더가 넘어오면 도구 폴더 전체가 지워진다
    if (!releaseId || releaseId === STATE_DIR || /[/.]/.test(releaseId)) throw new Error(`지울 수 없는 폴더 이름이다: '${releaseId}'`)
    const base = this.key(releaseId) + '/'
    const meta = base + META_FILE
    const keys = (await this.listKeys(base)).map((o) => o.key)
    // 메타 파일을 먼저 지운다. 도중에 끊겨도 완성된 릴리스로 보이지 않는다
    const ordered = [...keys.filter((k) => k === meta), ...keys.filter((k) => k !== meta)]
    for (let i = 0; i < ordered.length; i += 1000) {
      const res = await this.client.send(
        new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: ordered.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true } }),
      )
      const failed = res.Errors ?? []
      if (failed.length) throw new Error(`${failed.length}개를 지우지 못했다 (${failed[0]?.Key}: ${failed[0]?.Code})`)
    }
    return ordered.length
  }

  private async readHistory(keys: string[]): Promise<HistoryEntry[]> {
    const out: (HistoryEntry | null)[] = new Array(keys.length).fill(null)
    await pool(
      keys.map((key, i) => ({ key, i })),
      CONCURRENCY,
      async ({ key, i }) => {
        const res = await this.getJson<HistoryEntry>(key)
        if (res && typeof res.value?.at === 'string' && typeof res.value?.action === 'string') out[i] = res.value
      },
    )
    return out.filter((e): e is HistoryEntry => e !== null)
  }
}
