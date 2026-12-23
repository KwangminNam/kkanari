/**
 * AWS 클라이언트의 제한 시간. 응답이 없으면 **끊고 오류를 낸다.**
 *
 * SDK의 requestTimeout은 그것만 적으면 경고만 찍고 계속 기다린다. throwOnRequestTimeout이 있어야 끊는다.
 * 급할 때 치는 롤백이 한없이 기다리면 안 되므로, 클라이언트를 만드는 곳은 모두 이 함수를 쓴다.
 */
export function limits(requestMs: number, connectMs: number): { requestTimeout: number; connectionTimeout: number; throwOnRequestTimeout: true } {
  return { requestTimeout: requestMs, connectionTimeout: connectMs, throwOnRequestTimeout: true }
}

/** 이력 한 건을 쓰는 데 기다리는 시간. 상태는 이미 바뀐 뒤라서 오래 기다리지 않는다 */
export const HISTORY_WRITE_MS = 3_000
