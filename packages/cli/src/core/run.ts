/**
 * 진행 상태. KVS의 두 번째 키(`<key>.run`)에 둔다. 엣지는 읽지 않는다.
 *
 * "방문자에게 무엇이 나가는가"는 첫 번째 키(ChannelState)에, "어떻게 시작했고 어디까지 왔는가"는 여기에 둔다.
 * 두 키는 항상 한 번에 함께 쓰고(UpdateKeys) 같은 쓰기 번호를 넣는다.
 * S3에 따로 두면 한쪽만 써졌을 때 어긋나고, S3를 고쳐 승인을 건너뛸 수 있다.
 */
export type Phase = 'progressing' | 'awaiting-approval' | 'paused'

/** 일정의 한 단계 */
export interface PlanStep {
  /** 비율(%) */
  weight: number
  pauseSec: number
  approval: boolean
  segments: string[]
}

export interface RunState {
  /** 카나리 ID와 salt. 첫 번째 키와 같아야 한다 */
  canary: string
  salt: string
  phase: Phase
  /** 멈춤에서 resume하면 돌아갈 상태. 멈춤이 아니면 null */
  resumePhase: 'progressing' | 'awaiting-approval' | null
  /** 일정의 단계 번호. 첫 단계 승인 대기는 -1, 수동 조작 중이면 null */
  step: number | null
  /** 지금 단계에 들어온 시각(초) */
  stepAt: number
  /** 일정 이름과 단계. 일정 없이 시작했으면 null */
  planName: string | null
  plan: PlanStep[] | null
  /** 롤백 기준. 없으면 null. 지표 주소와 토큰 이름은 넣지 않는다 */
  guard: Record<string, unknown> | null
  /** 유효 시간(초). 끄면 null */
  leaseSec: number | null
  /** 시작 시각(초), 실행자, 시작 비율(%) */
  startedAt: number
  by: string
  initialWeight: number
  /** 시작할 때 버킷 루트 index.html의 ETag와 마지막 수정 시각(초). finish가 그 뒤 사내 배포가 있었는지 본다 */
  rootEtag: string | null
  rootModified: number | null
}

export const RUN_VERSION = 1

/**
 * 읽은 결과.
 * - empty: 카나리가 없다 (정상)
 * - missing: 키가 아예 없다
 * - broken: 값이 있는데 읽을 수 없다
 * - newer: 형식 버전이 이 CLI보다 높다. 깨진 것과 구분한다 (CLI를 올려야 한다)
 */
export type RunRead =
  | { kind: 'run'; rev: number; run: RunState }
  | { kind: 'empty'; rev: number }
  | { kind: 'missing' }
  | { kind: 'broken' }
  | { kind: 'newer'; version: number }

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)
const isSec = (v: unknown): v is number => isInt(v) && v > 0
const PHASES: readonly string[] = ['progressing', 'awaiting-approval', 'paused']

export function serializeRun(run: RunState | null, rev: number): string {
  if (!run) return JSON.stringify({ v: RUN_VERSION, r: rev })
  return JSON.stringify({
    v: RUN_VERSION,
    r: rev,
    c: run.canary,
    x: run.salt,
    ph: run.phase,
    rp: run.resumePhase,
    n: run.step,
    t: run.stepAt,
    pn: run.planName,
    pl: run.plan
      ? run.plan.map((s) => [Math.round(s.weight * 100), s.pauseSec, s.approval ? 1 : 0, ...(s.segments.length ? [s.segments] : [])])
      : null,
    gd: run.guard,
    l: run.leaseSec,
    s: run.startedAt,
    by: run.by,
    re: run.rootEtag,
    rm: run.rootModified,
    iw: Math.round(run.initialWeight * 100),
  })
}

export function parseRun(raw: unknown): RunRead {
  if (raw === null || raw === undefined) return { kind: 'missing' }
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return { kind: 'broken' }
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'broken' }
  const r = raw as Record<string, unknown>
  if (isInt(r.v) && r.v > RUN_VERSION) return { kind: 'newer', version: r.v }
  if (r.v !== RUN_VERSION || !isInt(r.r) || r.r < 0) return { kind: 'broken' }
  if (r.c === undefined) return { kind: 'empty', rev: r.r }

  let plan: PlanStep[] | null = null
  if (r.pl !== null) {
    if (!Array.isArray(r.pl) || r.pl.length === 0) return { kind: 'broken' }
    plan = []
    for (const s of r.pl as unknown[]) {
      if (!Array.isArray(s) || s.length < 3 || s.length > 4) return { kind: 'broken' }
      const [w, pause, approval, segs] = s as unknown[]
      if (!isInt(w) || w < 0 || w > 10000 || !isInt(pause) || pause < 0 || (approval !== 0 && approval !== 1)) return { kind: 'broken' }
      if (segs !== undefined && !(Array.isArray(segs) && segs.every((x) => typeof x === 'string'))) return { kind: 'broken' }
      plan.push({ weight: w / 100, pauseSec: pause, approval: approval === 1, segments: (segs as string[] | undefined) ?? [] })
    }
  }
  const ok =
    typeof r.c === 'string' && r.c !== '' &&
    typeof r.x === 'string' &&
    typeof r.ph === 'string' && PHASES.includes(r.ph) &&
    (r.rp === null || r.rp === 'progressing' || r.rp === 'awaiting-approval') &&
    (r.ph === 'paused') === (r.rp !== null) &&
    (r.n === null || (isInt(r.n) && r.n >= -1 && plan !== null && r.n < plan.length)) &&
    isSec(r.t) &&
    (r.pn === null || typeof r.pn === 'string') &&
    (r.pn === null) === (plan === null) &&
    (r.gd === null || (typeof r.gd === 'object' && !Array.isArray(r.gd))) &&
    (r.l === null || isSec(r.l)) &&
    isSec(r.s) &&
    typeof r.by === 'string' &&
    (r.re === null || typeof r.re === 'string') &&
    (r.rm === null || isSec(r.rm)) &&
    isInt(r.iw) && r.iw >= 0 && r.iw <= 10000
  if (!ok) return { kind: 'broken' }
  return {
    kind: 'run',
    rev: r.r,
    run: {
      canary: r.c as string,
      salt: r.x as string,
      phase: r.ph as Phase,
      resumePhase: r.rp as RunState['resumePhase'],
      step: r.n as number | null,
      stepAt: r.t as number,
      planName: r.pn as string | null,
      plan,
      guard: r.gd as Record<string, unknown> | null,
      leaseSec: r.l as number | null,
      startedAt: r.s as number,
      by: r.by as string,
      initialWeight: (r.iw as number) / 100,
      rootEtag: r.re as string | null,
      rootModified: r.rm as number | null,
    },
  }
}
