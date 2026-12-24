// CloudFront Function (viewer-request) 접착 코드.
// 위쪽에 route.ts의 컴파일 결과가 붙고, 맨 위에 `import cf from 'cloudfront'`가 붙는다.
// 여기서는 CloudFront 이벤트를 route()의 입력·출력으로 번역만 한다.

// OPTIONS·DEPS는 scripts/bundle.mjs가 파일 맨 위에 선언한다 (doctor가 OPTIONS를 꺼내 읽는다)

function headerValue(headers, name) {
  return headers[name] ? headers[name].value : '';
}

function toInput(event) {
  var req = event.request;
  var cookies = {};
  var names = Object.keys(req.cookies || {});
  for (var i = 0; i < names.length; i++) cookies[names[i]] = req.cookies[names[i]].value;
  var q = req.querystring && req.querystring[PIN_QUERY];
  var headers = {};
  var hnames = Object.keys(req.headers || {});
  for (var h = 0; h < hnames.length; h++) headers[hnames[h]] = req.headers[hnames[h]].value;
  return {
    uri: req.uri,
    pinQuery: q ? q.value : undefined,
    cookies: cookies,
    ip: (event.viewer && event.viewer.ip) || '',
    userAgent: headerValue(req.headers, 'user-agent'),
    acceptLanguage: headerValue(req.headers, 'accept-language'),
    headers: headers,
    now: Math.floor(Date.now() / 1000),
  };
}

async function handler(event) {
  var req = event.request;

  // 요청자가 넣은 x-canary-* 헤더는 믿지 않는다. viewer-response가 이 헤더만 보고 응답을 꾸민다
  var names = Object.keys(req.headers);
  for (var i = 0; i < names.length; i++) {
    if (names[i].indexOf('x-canary-') === 0) delete req.headers[names[i]];
  }

  var state = null;
  try {
    // CloudFront 런타임은 함수 인자 자리의 await를 받지 않는다 (SyntaxError: await in arguments)
    var raw = await cf.kvs().get(OPTIONS.key, { format: 'json' });
    state = parseState(raw);
  } catch (e) {}

  var result;
  try {
    result = route(toInput(event), state, OPTIONS, DEPS);
  } catch (e) {
    // 판단하다 실패하면 붙이기 전처럼 그대로 보낸다
    return req;
  }

  if (result.kind === 'pass') {
    if (result.active) req.headers['x-canary-active'] = { value: '1' };
    if (result.root) req.headers['x-canary-root'] = { value: '1' };
    if (result.pinned) req.headers['x-canary-pinned'] = { value: '1' };
    return req;
  }
  if (result.kind === 'deny') {
    // 브라우저가 거절을 기억하지 않게 한다. 없는 버전의 404는 1~2분 뒤(퍼진 뒤)에는 200이 될 수 있다
    return { statusCode: result.status, statusDescription: result.status === 403 ? 'Forbidden' : result.status === 404 ? 'Not Found' : 'Bad Request', headers: { 'cache-control': { value: 'no-store' } } };
  }
  if (result.kind === 'status') {
    return {
      statusCode: 200,
      statusDescription: 'OK',
      headers: { 'content-type': { value: 'application/json' }, 'cache-control': { value: 'no-store' } },
      body: result.body,
    };
  }
  if (result.kind === 'redirect') {
    var res = {
      statusCode: 302,
      statusDescription: 'Found',
      headers: {
        location: { value: result.uri + buildQuery(req.querystring, PIN_QUERY) },
        'cache-control': { value: 'no-store' },
      },
      cookies: {},
    };
    res.cookies[OPTIONS.cookie + '_pin'] =
      result.pin === 'clear'
        ? { value: '', attributes: 'Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax' }
        : result.pin === 'missing'
          ? // 앱 안 패널이 읽고 지워야 하므로 HttpOnly를 붙이지 않는다
            { value: MISSING_PIN, attributes: 'Path=/; Max-Age=60; Secure; SameSite=Lax' }
          : { value: result.pin, attributes: 'Path=/; Secure; HttpOnly; SameSite=Lax' };
    return res;
  }

  req.uri = result.uri;
  req.headers['x-canary-release'] = { value: result.release };
  req.headers['x-canary-channel'] = { value: result.channel };
  if (result.pinned) req.headers['x-canary-pinned'] = { value: '1' };
  if (result.segment) req.headers['x-canary-segment'] = { value: result.segment };
  return req;
}
