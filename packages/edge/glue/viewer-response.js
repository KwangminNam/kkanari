// CloudFront Function (viewer-response) 접착 코드.
// KVS를 읽지 않는다. 방문자 쿠키는 viewer-request와 같은 식으로 다시 계산한다.

// OPTIONS·DEPS는 scripts/bundle.mjs가 파일 맨 위에 선언한다 (doctor가 OPTIONS를 꺼내 읽는다)

function headerValue(headers, name) {
  return headers[name] ? headers[name].value : '';
}

function handler(event) {
  var req = event.request;
  var res = event.response;
  try {
    var cookies = {};
    var names = Object.keys(req.cookies || {});
    for (var i = 0; i < names.length; i++) cookies[names[i]] = req.cookies[names[i]].value;

    var out = respond(
      {
        uri: req.uri,
        cookies: cookies,
        ip: (event.viewer && event.viewer.ip) || '',
        userAgent: headerValue(req.headers, 'user-agent'),
        acceptLanguage: headerValue(req.headers, 'accept-language'),
        release: headerValue(req.headers, 'x-canary-release') || undefined,
        channel: headerValue(req.headers, 'x-canary-channel') || undefined,
        pinned: headerValue(req.headers, 'x-canary-pinned') || undefined,
        segment: headerValue(req.headers, 'x-canary-segment') || undefined,
      },
      OPTIONS,
      DEPS
    );

    res.headers['x-canary-proto'] = { value: String(PROTO) };
    if (out.cacheControl) res.headers['cache-control'] = { value: out.cacheControl };
    if (out.cookie) {
      if (!res.cookies) res.cookies = {};
      res.cookies[out.cookie.name] = { value: out.cookie.value, attributes: out.cookie.attributes };
    }
    // viewer-request가 붙인 헤더가 보일 때만 (런타임 패키지와 디버깅용)
    if (out.release && out.channel) {
      res.headers['x-canary-release'] = { value: out.release };
      res.headers['x-canary-channel'] = { value: out.channel };
      res.headers['server-timing'] = {
        value:
          'canary-channel;desc="' + out.channel + '", canary-release;desc="' + out.release + '"' +
          (out.pinned ? ', canary-pinned;desc="1"' : '') +
          (out.segment ? ', canary-segment;desc="' + out.segment + '"' : ''),
      };
    }
  } catch (e) {}
  return res;
}
