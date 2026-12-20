import { getChannel, release, reloadOnChunkError } from '@kkanari/runtime'
import './style.css'

reloadOnChunkError()

const app = document.querySelector<HTMLElement>('#app')!
app.innerHTML = `
  <h1>kkanari 예제</h1>
  <p>릴리스 <code>${release}</code> · 채널 <code>${getChannel() ?? '알 수 없음'}</code></p>
  <p>주소 <code>${location.pathname}</code></p>
  <button id="more">나눠 둔 조각 불러오기</button>
  <pre id="out"></pre>
`

document.querySelector('#more')!.addEventListener('click', async () => {
  // 동적 import로 나뉜 조각도 이 릴리스의 폴더에서 받아야 한다
  const { describe } = await import('./lazy.js')
  document.querySelector('#out')!.textContent = describe()
})
