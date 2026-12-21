import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { extname } from 'node:path'
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { STABLE_MIRROR } from '@kkanari/edge'
import type { RolloutState } from '../core/state.js'
import {
  ConflictError,
  ReleaseExistsError,
  type LocalFile,
  type ReleaseEntry,
  type ReleaseMeta,
  type ReleaseStorage,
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
/** stable 미러는 promote 때마다 덮어쓰는 폴더다. 짧게만 둔다 */
const MIRROR = 'public, max-age=0, s-maxage=60'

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

export function cacheControlOf(path: string): string {
  return /\.html?$/i.test(path) ? HTML : IMMUTABLE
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

export class S3ReleaseStorage implements ReleaseStorage {
  private readonly client: S3Client

  constructor(
    private readonly bucket: string,
    private readonly prefix: string,
    region: string,
    client?: S3Client,
  ) {
    this.client = client ?? new S3Client({ region })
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
              CacheControl: cacheControlOf(file.path),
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

  async list(): Promise<ReleaseEntry[]> {
    const ids: string[] = []
    let token: string | undefined
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: this.prefix + '/',
          Delimiter: '/',
          ContinuationToken: token,
        }),
      )
      for (const p of res.CommonPrefixes ?? []) {
        const id = (p.Prefix ?? '').slice(this.prefix.length + 1).replace(/\/$/, '')
        if (id && !id.startsWith('_')) ids.push(id)
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (token)

    const entries: ReleaseEntry[] = []
    await pool(ids, CONCURRENCY, async (id) => {
      const meta = await this.getMeta(id)
      let lastModified = meta?.createdAt
      if (!lastModified) {
        const objects = await this.listKeys(this.key(id) + '/')
        const newest = Math.max(0, ...objects.map((o) => o.lastModified?.getTime() ?? 0))
        lastModified = new Date(newest).toISOString()
      }
      entries.push({ id, meta, lastModified })
    })
    return entries
  }

  private async deleteKeys(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
      await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
        }),
      )
    }
  }

  async remove(releaseId: string): Promise<void> {
    if (!releaseId || releaseId.startsWith('_')) throw new Error(`지울 수 없는 폴더다: ${releaseId}`)
    const base = this.key(releaseId) + '/'
    const keys = (await this.listKeys(base)).map((o) => o.key)
    // 메타데이터를 먼저 지워 "미완성"으로 만든 뒤 나머지를 지운다
    const meta = base + META_FILE
    if (keys.includes(meta)) await this.deleteKeys([meta])
    await this.deleteKeys(keys.filter((k) => k !== meta))
  }

  async mirrorStable(releaseId: string): Promise<void> {
    const src = this.key(releaseId) + '/'
    const dst = this.key(STABLE_MIRROR) + '/'
    const sources = (await this.listKeys(src)).map((o) => o.key.slice(src.length))
    if (!sources.includes(META_FILE)) throw new Error(`릴리스 ${releaseId}가 없거나 업로드가 끝나지 않았다`)

    const copy = (path: string) =>
      this.client.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          Key: dst + path,
          CopySource: `${this.bucket}/${(src + path).split('/').map(encodeURIComponent).join('/')}`,
          MetadataDirective: 'REPLACE',
          ContentType: contentTypeOf(path),
          CacheControl: path === META_FILE ? 'no-store' : MIRROR,
        }),
      )
    await pool(
      sources.filter((p) => p !== META_FILE),
      CONCURRENCY,
      async (path) => void (await copy(path)),
    )
    await copy(META_FILE)

    // 새 stable에 없는 옛 파일을 치운다
    const wanted = new Set(sources)
    const stale = (await this.listKeys(dst)).map((o) => o.key).filter((k) => !wanted.has(k.slice(dst.length)))
    if (stale.length) await this.deleteKeys(stale)
  }

  async getMirror(): Promise<string | null> {
    return (await this.getJson<ReleaseMeta>(this.key(STABLE_MIRROR, META_FILE)))?.value.id ?? null
  }

  private get stateKey(): string {
    return this.key(STATE_DIR, 'state.json')
  }

  async readRollout(): Promise<{ rollout: RolloutState | null; version: string | null }> {
    const res = await this.getJson<RolloutState>(this.stateKey)
    if (!res || res.value?.version !== 1) return { rollout: null, version: res?.etag ?? null }
    return { rollout: res.value, version: res.etag }
  }

  async writeRollout(rollout: RolloutState, expectedVersion: string | null): Promise<{ version: string }> {
    try {
      const res = await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.stateKey,
          Body: JSON.stringify(rollout, null, 2),
          ContentType: 'application/json; charset=utf-8',
          CacheControl: 'no-store',
          ...(expectedVersion === null ? { IfNoneMatch: '*' } : { IfMatch: expectedVersion }),
        }),
      )
      return { version: res.ETag ?? '' }
    } catch (e) {
      if (isPreconditionFailure(e)) throw new ConflictError()
      throw e
    }
  }
}
