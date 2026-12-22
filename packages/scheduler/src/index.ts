/**
 * Lambda 진입점. EventBridge Scheduler가 1분마다 부른다.
 *
 * 환경변수 (Terraform 모듈이 넣는다)
 *   KKANARI_APP, KKANARI_BUCKET, KKANARI_KVS_ARN   필수
 *   KKANARI_KEY, KKANARI_PREFIX                    기본 state, _kk
 *   KKANARI_SITE_URL       사이트 주소. 있으면 카나리가 없을 때 KVS API를 부르지 않는다
 *   KKANARI_METRICS        지표 연결(JSON). 설정 파일의 guard.provider와 같은 모양
 *   KKANARI_TOPIC_ARN      알림을 보낼 SNS 주제
 *   KKANARI_SECRETS        비밀값의 위치(JSON). { "환경변수 이름": "SSM 파라미터 이름" }
 *
 * 비밀값은 Terraform 변수로 받지 않는다(상태 파일에 평문으로 남는다). SSM 파라미터의 이름만 받아 여기서 읽는다.
 */
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns'
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm'
import { createHandler } from '@kkanari/cli/lambda'

const timeout = { requestTimeout: 5_000, connectionTimeout: 2_000 }
const sns = new SNSClient({ requestHandler: timeout })
const ssm = new SSMClient({ requestHandler: timeout })

export const handler: () => Promise<unknown> = createHandler({
  publish: async (notice) => {
    const topic = process.env.KKANARI_TOPIC_ARN
    if (!topic) return
    // SNS의 제목은 100자까지이고 줄바꿈을 받지 않는다
    await sns.send(new PublishCommand({ TopicArn: topic, Subject: notice.subject.replace(/\s+/g, ' ').slice(0, 100), Message: notice.body }))
  },
  loadSecrets: async () => {
    const raw = process.env.KKANARI_SECRETS
    if (!raw) return {}
    const names = JSON.parse(raw) as Record<string, string>
    const wanted = Object.values(names)
    if (!wanted.length) return {}
    const res = await ssm.send(new GetParametersCommand({ Names: wanted, WithDecryption: true }))
    const byName = new Map((res.Parameters ?? []).map((p) => [p.Name, p.Value]))
    const out: Record<string, string> = {}
    for (const [envName, param] of Object.entries(names)) {
      const value = byName.get(param)
      if (value === undefined) throw new Error(`SSM 파라미터 ${param}을 읽지 못했다 (환경변수 ${envName}에 쓸 값)`)
      out[envName] = value
    }
    return out
  },
})
