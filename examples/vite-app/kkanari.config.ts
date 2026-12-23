import { defineConfig } from '@kkanari/cli'

export default defineConfig({
  app: 'example',
  provider: {
    type: 'aws',
    region: 'ap-northeast-2',
    bucket: 'example-releases',
    // `kkanari link`가 채운다
    kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/00000000-0000-0000-0000-000000000000',
  },
  build: { command: 'pnpm build', outDir: 'dist', exclude: ['**/*.map'] },
  routing: { mode: 'spa' },
  rollout: {
    steps: [
      { weight: 5, pause: '30m' },
      { weight: 25, pause: '1h' },
      { weight: 100, approval: true },
    ],
    // 이름 붙인 일정. kkanari canary --plan fast 처럼 고른다. 주지 않으면 위의 steps를 따른다
    plans: {
      fast: [{ weight: 20, pause: '5m' }, { weight: 50 }],
      slow: [
        { weight: 1, pause: '1d' },
        { weight: 5, pause: '1d' },
        { weight: 25, pause: '1d' },
        { weight: 50, approval: true },
      ],
    },
  },
})
