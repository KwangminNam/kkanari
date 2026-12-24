// 남의 사이트가 <script src="https://js.example.com/v1/payment.js">로 불러 가는 SDK.
// 무거운 부분은 쓸 때 따로 불러온다 (조각)
window.PaymentSDK = {
  version: '2.0.0',
  pay: () => import('./heavy.js').then((m) => m.pay()),
}
