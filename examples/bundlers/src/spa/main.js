document.body.textContent = 'app'
// 화면을 옮길 때 불러오는 조각
window.openSettings = () => import('./lazy.js').then((m) => m.settings())
