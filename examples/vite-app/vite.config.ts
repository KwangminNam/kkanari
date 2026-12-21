import { canary } from '@kkanari/vite'
import { defineConfig } from 'vite'

export default defineConfig({ plugins: [canary({ panel: true })] })
