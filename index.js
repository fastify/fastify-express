'use strict'

const fp = require('fastify-plugin')
const Express = require('express')
const parseUrl = require('parseurl')
const { parse, pathToRegexp, stringify, TokenData } = require('path-to-regexp')
const kMiddlewares = Symbol('fastify-express-middlewares')
const kDynamicMountMatchers = Symbol('fastify-express-dynamic-mount-matchers')
const kChildren = Symbol('fastify-express-children')

function fastifyExpress (fastify, options, next) {
  const {
    expressHook = 'onRequest',
    createProxyHandler
  } = options

  const { initialConfig } = fastify
  // Fastify always reports the router options it uses in initialConfig.routerOptions,
  // top-level options included.
  const { routerOptions } = initialConfig
  const duplicateSlashes = routerOption(initialConfig, 'ignoreDuplicateSlashes')
  const semicolonDelimiter = routerOption(initialConfig, 'useSemicolonDelimiter')
  // Express is handed the path normalized with an option on when the router
  // may use it, and runConnect rejects a request that a middleware would match
  // only with the option off (see hasOptionDependentMount).
  const ignoreDuplicateSlashes = duplicateSlashes !== false
  const useSemicolonDelimiter = semicolonDelimiter !== false
  // The other ways the router may normalize a request path.
  const alternativeUrlOptions = optionValues(duplicateSlashes)
    .flatMap(collapse => optionValues(semicolonDelimiter).map(split => ({
      ignoreDuplicateSlashes: collapse,
      useSemicolonDelimiter: split
    })))
    .slice(1)
  const caseSensitive = routerOptions.caseSensitive

  fastify.decorate('use', use)
  fastify[kMiddlewares] = []
  fastify[kDynamicMountMatchers] = []
  fastify[kChildren] = []
  fastify.decorate('express', Express())
  fastify.express.disable('x-powered-by')

  fastify
    .addHook(expressHook, enhanceRequest)
    .addHook(expressHook, runConnect)
    .addHook('onRegister', onRegister)

  function use (path, ...handlers) {
    // Like Express, accept several middleware after the path, which Express
    // also accepts as an array.
    const fn = handlers.length > 1 ? handlers : handlers[0]
    // Express flattens nested arrays of mount paths, so every path in them must
    // be rewritten below.
    if (Array.isArray(path)) {
      path = path.flat(Infinity)
    }
    // With ignoreDuplicateSlashes the router collapses repeated slashes in the
    // routes it registers and in the request URL (see normalizeUrl), so mount
    // paths must be collapsed too or they can never match.
    const prefix = encodeMountPath(ignoreDuplicateSlashes ? removeDuplicateSlashes(this.prefix) : this.prefix)
    if (typeof path === 'string') {
      path = prefixMountPath(path, prefix, ignoreDuplicateSlashes)
    } else if (Array.isArray(path) && path.length > 0 && typeof path[0] !== 'function') {
      path = path.flatMap(p => prefixMountPath(p, prefix, ignoreDuplicateSlashes))
    } else if (path instanceof RegExp) {
      path = prefixRegExp(path, prefix)
    }

    if (caseSensitive === false) {
      // The request path is lowercased to mirror the router (see
      // enhanceRequest), so a mount path, and the plugin prefix rewritten into
      // it, must match it whatever the spelling of the request (see foldMountPath).
      path = Array.isArray(path) ? path.map(foldMountPath) : foldMountPath(path)
    }
    addMiddleware(this, path, fn)
    return this
  }

  // Like a Fastify hook, a middleware also runs for the plugins that were
  // already registered in the instance, so it is added to them as well.
  function addMiddleware (instance, path, fn) {
    instance[kMiddlewares].push([path, fn])
    instance[kDynamicMountMatchers].push(...compileDynamicMountMatchers(path))
    expressUse(instance.express, path, fn)
    for (const child of instance[kChildren]) {
      addMiddleware(child, path, fn)
    }
  }

  function enhanceRequest (req, reply, next) {
    // Allow attaching custom Proxy handlers to Express req
    if (typeof createProxyHandler === 'function') {
      const rawRequest = req.raw
      req.raw = new Proxy(rawRequest, createProxyHandler(req))
      // Express sets `res.req` to the Proxy, but Node.js expects the request
      // it created there when the response finishes
      reply.raw.prependOnceListener('finish', () => {
        reply.raw.req = rawRequest
      })
    }

    const { url } = req.raw
    req.raw.originalUrl = url

    const normalizedUrl = normalizeUrl(url, {
      ignoreDuplicateSlashes,
      useSemicolonDelimiter
    })

    if (normalizedUrl === null) {
      const error = new Error('Invalid URL')
      error.statusCode = 400
      next(error)
      return
    }

    // With case-insensitive routing, Express matches path-scoped middleware on
    // a path folded the way find-my-way folds it. Route handlers get the
    // original spelling back once Express is done (see runConnect).
    req[kNormalizedUrl] = normalizedUrl
    req.raw.url = caseSensitive === false ? foldPath(normalizedUrl) : normalizedUrl
    req.raw.id = req.id
    req.raw.hostname = req.hostname
    req.raw.ip = req.ip
    req.raw.ips = req.ips
    req.raw.log = req.log
    reply.raw.log = req.log

    let replySent = false
    reply.raw.send = function send (...args) {
      if (replySent) {
        return
      }

      replySent = true
      // Restore req.raw.url to its original value https://github.com/fastify/fastify-express/issues/11
      req.raw.url = normalizedUrl
      return reply.send.apply(reply, args)
    }

    // backward compatibility for body-parser
    if (req.body) {
      req.raw.body = req.body
    }
    // backward compatibility for cookie-parser
    if (req.cookies) {
      req.raw.cookies = req.cookies
    }

    // ** Request **
    Object.defineProperty(req.raw, 'protocol', {
      get () {
        return req.protocol
      }
    })

    // ** Response **
    Object.defineProperty(reply.raw, 'headersSent', {
      get () { return replySent },
      configurable: true
    })

    next()
  }

  function runConnect (req, reply, next) {
    if (hasOptionDependentMount(this.express, req)) {
      const error = new Error('Ambiguous URL')
      error.statusCode = 400
      next(error)
      return
    }

    // An empty segment can match a Fastify route while the Express mount on the
    // same dynamic pattern is skipped, bypassing its middleware. Reject such
    // ambiguous requests. Only a route with parameters or a wildcard can take
    // the empty segment: a static route (e.g. `/users/` next to a
    // `/users/:id` mount) is not covered by the mount, as in Express.
    if (isDynamicRoute(req.routeOptions.url) && (
      hasAmbiguousDynamicMount(this[kDynamicMountMatchers], req.raw) ||
      hasAmbiguousNestedMount(this.express, req)
    )) {
      const error = new Error('Invalid route parameter')
      error.statusCode = 400
      next(error)
      return
    }

    if (caseSensitive === false && req.routeOptions.url !== undefined && hasCaseSensitiveMount(this.express, req)) {
      const error = new Error('Express middleware matches this path case-sensitively')
      error.statusCode = 500
      next(error)
      return
    }

    if (this[kMiddlewares].length > 0) {
      for (const [headerName, headerValue] of Object.entries(reply.getHeaders())) {
        reply.raw.setHeader(headerName, headerValue)
      }

      if (req.raw.isLightMyRequest) {
        keepInjectPrototype(req.raw)
        keepInjectPrototype(reply.raw)
      }

      this.express(req.raw, reply.raw, caseSensitive === false ? restoreUrl : next)
    } else if (caseSensitive === false) {
      restoreUrl()
    } else {
      next()
    }

    // Hand route handlers the URL in its original spelling (see enhanceRequest).
    function restoreUrl (err) {
      if (req.raw.url === foldPath(req[kNormalizedUrl])) {
        req.raw.url = req[kNormalizedUrl]
      }
      next(err)
    }
  }

  function onRegister (instance) {
    const middlewares = instance[kMiddlewares].slice()
    const dynamicMountMatchers = instance[kDynamicMountMatchers].slice()
    instance[kMiddlewares] = middlewares.slice()
    instance[kDynamicMountMatchers] = dynamicMountMatchers.slice()
    // Until it is replaced, the list is the one of the instance the plugin is
    // registered in, as is the list of middlewares.
    instance[kChildren].push(instance)
    instance[kChildren] = []
    instance.decorate('express', Express())
    instance.express.disable('x-powered-by')
    instance.decorate('use', use)
    for (const [path, fn] of middlewares) {
      expressUse(instance.express, path, fn)
    }
  }

  // Express Routers and applications passed to use() match their own mount
  // paths, which compileDynamicMountMatchers cannot see. A request with an
  // empty parameter or wildcard value is ambiguous when one of them would
  // match the route's path with that value filled in, but not the request.
  function hasAmbiguousNestedMount (app, req) {
    const path = parseUrl(req.raw).pathname
    const values = Object.values(req.params)
    // An empty segment can also hide in a wildcard value (`/files//a`) or
    // behind a later parameter with the same name.
    const hasEmptySegment = path.includes('//') || req.params['*']?.endsWith('/')
    if (!values.includes('') && !hasEmptySegment) {
      return false
    }

    return ['a', '1'].some(placeholder => {
      if (hasEmptySegment && hasHiddenMount(app.router.stack, path, fillSegments(path, placeholder), true)) {
        return true
      }
      let filled = spellRoutePath(req.routeOptions.url, req.params, placeholder)
      if (ignoreDuplicateSlashes) {
        filled = removeDuplicateSlashes(filled)
      }
      if (caseSensitive === false) {
        filled = foldPath(filled)
      }
      return hasHiddenMount(app.router.stack, path, filled, true)
    })
  }

  // When initialConfig cannot tell whether the router collapses duplicate
  // slashes or ends the path at `;`, Express is handed the path normalized as
  // if it did. A middleware that would match the path normalized the other way
  // only could then be skipped for a request the router serves.
  function hasOptionDependentMount (app, req) {
    if (alternativeUrlOptions.length === 0) {
      return false
    }

    const path = parseUrl(req.raw).pathname
    return alternativeUrlOptions.some(urlOptions => {
      // enhanceRequest has rejected a URL that cannot be decoded, which cannot
      // be however its path is split.
      let expected = normalizeUrl(req.raw.originalUrl, urlOptions).split('?', 1)[0]
      if (caseSensitive === false) {
        expected = foldPath(expected)
      }
      return expected !== path && hasHiddenMount(app.router.stack, path, expected, true)
    })
  }

  // With case-insensitive routing, a matcher inside an Express Router or
  // application can still match case-sensitively (a RegExp mount path without
  // the `i` flag, `Router({ caseSensitive: true })`, `case sensitive routing`),
  // and the `i` flag of a RegExp does not fold some characters as
  // toLowerCase() does. Such a matcher would skip the request whatever its
  // spelling, since Express is handed the lowercased path, so look for one
  // that matches the route's own spelling but not its lowercased spelling.
  function hasCaseSensitiveMount (app, req) {
    let spelled = spellRoutePath(req.routeOptions.url, req.params, '')
    if (ignoreDuplicateSlashes) {
      spelled = removeDuplicateSlashes(spelled)
    }
    const folded = foldPath(spelled)
    return spelled !== folded && hasHiddenMount(app.router.stack, folded, spelled, false)
  }

  next()
}

// Whether the router uses a boolean option, or null when initialConfig cannot
// tell. Fastify fills `false` defaults into initialConfig.routerOptions
// whenever a routerOptions object is passed, while its router uses the
// deprecated top-level option for every key that object does not set, so a
// `false` there next to a top-level `true` may mean either.
function routerOption (initialConfig, key) {
  const value = initialConfig.routerOptions?.[key]
  const deprecated = initialConfig[key] === true
  if (value === false && deprecated) {
    return null
  }
  return value === true || deprecated
}

// The values to normalize a request path with for an option: both, on first,
// when the router may or may not use it.
function optionValues (value) {
  return value === null ? [true, false] : [value]
}

// Express replaces the prototype of req and res with its own, which drops the
// light-my-request methods (e.g. res.write/end) that collect the injected payload.
// Copying them onto the instance keeps them in place after the swap.
function keepInjectPrototype (obj) {
  const proto = Object.getPrototypeOf(obj)
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key !== 'constructor' && !Object.hasOwn(obj, key)) {
      Object.defineProperty(obj, key, {
        value: proto[key],
        writable: true,
        configurable: true
      })
    }
  }
}

function compileDynamicMountMatchers (path) {
  const paths = Array.isArray(path) ? path : [path]
  const matchers = []

  for (const mountPath of paths) {
    if (mountPath instanceof RegExp) {
      // A RegExp mount cannot be modelled as a string, so keep the pattern and
      // detect ambiguity by filling empty segments (see hasAmbiguousDynamicMount).
      matchers.push({
        express: new RegExp(mountPath.source, mountPath.flags.replace(/[gy]/g, '')),
        permissive: null
      })
      continue
    }

    if (typeof mountPath !== 'string') {
      continue
    }

    // Express strips trailing slashes from string mounts before matching.
    const loosened = mountPath === '/' ? mountPath : mountPath.replace(/\/+$/, '')
    const compiled = compileTokens(parse(loosened).tokens)
    if (compiled.dynamic) {
      matchers.push({
        express: pathToRegexp(loosened, { end: false }).regexp,
        permissive: new RegExp(`^(?:${compiled.source})(?:\\/$)?(?=\\/|$)`, 'i')
      })
    }
  }

  return matchers
}

function compileTokens (tokens) {
  let source = ''
  let dynamic = false

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.type === 'text') {
      source += token.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    } else if (token.type === 'param' || token.type === 'wildcard') {
      // Exclude the following literal's delimiter so adjacent parameters in a
      // single segment cannot overlap and cause catastrophic backtracking.
      const next = tokens[i + 1]
      const delimiter = next && next.type === 'text' ? next.value[0] : ''
      const excluded = delimiter && delimiter !== '/' ? delimiter.replace(/[-\]\\^]/g, '\\$&') : ''
      source += token.type === 'wildcard'
        ? (excluded ? `[^${excluded}]*` : '.*')
        : `[^${excluded}/]*`
      dynamic = true
    } else if (token.type === 'group') {
      const group = compileTokens(token.tokens)
      source += `(?:${group.source})?`
      dynamic ||= group.dynamic
    }
  }

  return { source, dynamic }
}

function isDynamicRoute (url) {
  return url !== undefined && /[:*]/.test(url)
}

function hasAmbiguousDynamicMount (matchers, rawRequest) {
  const path = parseUrl(rawRequest).pathname
  return matchers.some(matcher => {
    if (matcher.permissive === null) {
      // RegExp mount: ambiguous when the pattern misses only because a segment
      // is empty, i.e. it matches once the empty segments are filled.
      return !matcher.express.test(path) && matcher.express.test(fillEmptySegments(path))
    }
    return !matcher.express.test(path) && matcher.permissive.test(path)
  })
}

function fillSegments (path, placeholder) {
  return path.replace(/\/(?=\/|$)/g, `/${placeholder}`)
}

function fillEmptySegments (path) {
  return path
    .split('/')
    .map((segment, index) => index > 0 && segment.trim().length === 0 ? 'a' : segment)
    .join('/')
}

// Express wraps an application mounted with use() in a closure, so remember
// which application each wrapper runs (see innerStack).
const mountedApps = new WeakMap()

function expressUse (app, path, fn) {
  const stack = app.router.stack
  const start = stack.length
  if (fn == null) {
    app.use(path)
  } else {
    app.use(path, fn)
  }

  // Express adds one layer per middleware, in order, and takes the first
  // argument for one when it is a function or an array that starts with one.
  let first = path
  while (Array.isArray(first) && first.length > 0) {
    first = first[0]
  }
  const handles = (typeof first === 'function' ? [path, fn] : [fn])
    .flat(Infinity)
    .filter(handle => handle != null)
  handles.forEach((handle, i) => {
    if (isExpressApp(handle)) {
      mountedApps.set(stack[start + i].handle, handle)
    }
  })
}

function isExpressApp (handle) {
  return typeof handle.handle === 'function' && typeof handle.set === 'function'
}

// Whether a layer of an Express router stack, or of a Router or application
// mounted in it, matches `expected` but not `path`, the path Express is
// handed. Layers are matched as Express matches them, but without the side
// effects of Layer#match. `opaque` is the answer for an application that
// cannot be looked into.
function hasHiddenMount (stack, path, expected, opaque) {
  for (const layer of stack) {
    // An error-handling middleware does not run for the request.
    if (layer.handle.length === 4) {
      continue
    }

    const expectedMatch = matchLayer(layer, expected)
    if (expectedMatch === null) {
      continue
    }
    const match = matchLayer(layer, path)
    if (match === null) {
      return true
    }

    const inner = layer.route === undefined ? innerStack(layer.handle) : null
    // An application mounted inside another one cannot be looked into.
    if (inner === kOpaque) {
      if (opaque) {
        return true
      }
      continue
    }
    if (inner !== null && hasHiddenMount(inner, trimPath(path, match), trimPath(expected, expectedMatch), opaque)) {
      return true
    }
  }
  return false
}

// The part of `path` a layer consumes, or null when Express would skip it.
function matchLayer (layer, path) {
  // A Router or application from Express 4, which an application can pass to
  // use(), has layers of its own kind.
  if (layer.matchers === undefined) {
    return matchExpress4Layer(layer, path)
  }

  if (layer.slash) {
    return ''
  }

  let match = false
  for (let i = 0; !match && i < layer.matchers.length; i++) {
    match = layer.matchers[i](path)
  }
  if (!match) {
    return null
  }
  return isMountPrefix(layer, path, match.path, '/') ? match.path : null
}

function matchExpress4Layer (layer, path) {
  const { regexp } = layer
  if (regexp.fast_slash) {
    return ''
  }
  if (regexp.fast_star) {
    return path
  }

  const match = regexp.exec(path)
  if (match === null) {
    return null
  }
  // Express 4 also lets a mount end at a dot.
  return isMountPrefix(layer, path, match[0], '/.') ? match[0] : null
}

// A mount must match a prefix of the path that ends at a separator.
function isMountPrefix (layer, path, matched, separators) {
  return layer.route !== undefined || (
    path.startsWith(matched) &&
    (path.length === matched.length || separators.includes(path[matched.length]))
  )
}

// The path a Router or application mounted at `prefix` matches its own layers
// against: Express strips the prefix and keeps a leading slash.
function trimPath (path, prefix) {
  const rest = path.slice(prefix.length)
  return rest[0] === '/' ? rest : '/' + rest
}

const kOpaque = Symbol('fastify-express-opaque')

function innerStack (handle) {
  const app = mountedApps.get(handle) ?? handle
  if (Array.isArray(app.stack)) {
    return app.stack
  }
  if (isExpressApp(app)) {
    // Express 4 creates the router of an application on first use, as
    // `_router`, and throws on `router`.
    if (typeof app.lazyrouter === 'function') {
      return app._router?.stack ?? []
    }
    return app.router.stack
  }
  return handle.name === 'mounted_app' ? kOpaque : null
}

// Spell the path of a Fastify route the way normalizeUrl() spells a request
// for it, giving each parameter and wildcard its value, or `placeholder`
// when the value is empty.
function spellRoutePath (url, params, placeholder) {
  let path = ''
  for (let i = 0; i < url.length; i++) {
    if (url[i] === ':' && url[i + 1] === ':') {
      // `::` is a literal colon in find-my-way.
      path += ':'
      i++
    } else if (url[i] === ':') {
      // find-my-way ends a parameter name at `(`, `-`, `.` or `/`, and an
      // optional parameter is marked with a trailing `?`.
      let end = i + 1
      while (end < url.length && !'(-./'.includes(url[end])) {
        end++
      }
      const name = url.slice(i + 1, end).replace(/\?$/, '')
      if (url[end] === '(') {
        end = closingParenthesis(url, end)
      }
      path += spellParam(params[name], placeholder, /[%/?#;]/g)
      i = end - 1
    } else if (url[i] === '*') {
      // A wildcard value spans segments, so its slashes stay as they are.
      path += spellParam(params['*'], placeholder, /[%?#;]/g)
    } else {
      path += encodeMountPath(url[i])
    }
  }
  return path
}

// The index after the parenthesis closing the regular expression of a
// parameter, which starts at `start`.
function closingParenthesis (url, start) {
  let depth = 0
  let i = start
  for (; i < url.length; i++) {
    if (url[i] === '\\') {
      i++
    } else if (url[i] === '(') {
      depth++
    } else if (url[i] === ')' && --depth === 0) {
      break
    }
  }
  return i + 1
}

// A parameter value as normalizeUrl() leaves it: decoded, except for the
// characters that would end the path or the segment.
function spellParam (value, placeholder, reserved) {
  return value ? encodeParseurlFallbackChars(value.replace(reserved, encodeURIComponent)) : placeholder
}

function normalizeUrl (url, options) {
  const {
    ignoreDuplicateSlashes,
    useSemicolonDelimiter
  } = options

  // Match find-my-way's absolute-form handling before normalizing the path.
  // find-my-way routes the asterisk-form (`OPTIONS *`) as `/`, so Express is
  // handed `/` too. Any other target must start with `/` once an absolute-form
  // URL is resolved: find-my-way skips the first character of the path, so
  // Fastify routes `*admin` as `/admin`, while Express would not match it
  // against a mount on `/admin`.
  const originFormUrl = url === '*' ? '/' : getPathFromAbsoluteUrl(url)
  if (originFormUrl === null || originFormUrl[0] !== '/') {
    return null
  }

  // Split off the query string before decoding, as find-my-way does, so that
  // Express decodes it only once, as Fastify does.
  const { path, query } = splitPathAndQuery(originFormUrl, useSemicolonDelimiter)

  // Decode the path the way find-my-way does before routing: `%25` stays
  // encoded, so a literal `%` is not decoded a second time when Express
  // decodes route parameters.
  let decodedPath
  try {
    decodedPath = decodeURI(path.replaceAll('%25', '%2525'))
    // The query string is passed on undecoded, but malformed percent-encoding
    // in it is still rejected, as it was when the whole URL was decoded.
    decodeURI(query)
  } catch {
    return null
  }

  const normalizedPath = ignoreDuplicateSlashes ? removeDuplicateSlashes(decodedPath) : decodedPath

  return encodeParseurlFallbackChars(normalizedPath + query)
}

// Express reads req.url with parseurl, which hands a URL containing any of
// these characters to the legacy url.parse(). That parser rewrites `\` to `/`,
// so Express would match mount paths against a different path from the one
// Fastify routed. Percent-encoding them keeps parseurl on its fast path.
// U+2028 and U+2029 are encoded too: a regular expression treats them as line
// terminators, so `.`, `^` and `$` in a RegExp mount path would match them
// differently from the percent-encoded form plain Express sees.
const PARSEURL_FALLBACK_CHARS = /[\t\n\f\r #\u00a0\ufeff\u2028\u2029]/g

function encodeParseurlFallbackChars (url) {
  return url.replace(PARSEURL_FALLBACK_CHARS, encodeURIComponent)
}

// Spell a mount path the way normalizeUrl() spells the request path, so that
// it means what the same string means as a Fastify route: find-my-way also
// stores a literal `%` in a route as `%25`.
function encodeMountPath (path) {
  return encodeParseurlFallbackChars(path.replaceAll('%', '%25'))
}

const kNormalizedUrl = Symbol('fastify-express-normalized-url')

// Lowercase the path, not the query, as find-my-way does with caseSensitive: false.
function foldPath (url) {
  const queryIndex = url.indexOf('?')
  return queryIndex === -1
    ? url.toLowerCase()
    : url.slice(0, queryIndex).toLowerCase() + url.slice(queryIndex)
}

function getPathFromAbsoluteUrl (url) {
  const scheme = /^https?:\/\//i.exec(url)
  if (scheme === null) {
    return url
  }

  const authorityStart = scheme[0].length
  const pathStart = url.indexOf('/', authorityStart)
  const queryStart = url.indexOf('?', authorityStart)
  const fragmentStart = url.indexOf('#', authorityStart)

  let authorityEnd = url.length
  if (pathStart !== -1) {
    authorityEnd = pathStart
  }
  if (queryStart !== -1 && queryStart < authorityEnd) {
    authorityEnd = queryStart
  }

  if (fragmentStart !== -1 || authorityEnd === authorityStart || !URL.canParse(url)) {
    return null
  }

  if (authorityEnd === url.length) {
    return '/'
  }
  if (authorityEnd === queryStart) {
    return '/' + url.slice(queryStart)
  }
  return url.slice(pathStart)
}

function splitPathAndQuery (url, useSemicolonDelimiter) {
  // Like find-my-way, end the path at the first `?` or `#`, or at the first
  // `;` when useSemicolonDelimiter is set.
  const queryIndex = url.search(useSemicolonDelimiter ? /[?#;]/ : /[?#]/)

  if (queryIndex === -1) {
    return { path: url, query: '' }
  }

  return {
    path: url.slice(0, queryIndex),
    query: `?${url.slice(queryIndex + 1)}`
  }
}

// Express matches a string mount path with the `i` flag, which does not fold
// every character as toLowerCase() folds the request path (`İ` becomes `i̇`,
// `ẞ` becomes `ß`), so lowercase the literal text of the mount path the same
// way. Parameter names keep their case, since they name the values in
// req.params. A RegExp mount path gets the `i` flag.
function foldMountPath (p) {
  if (p instanceof RegExp) {
    return p.flags.includes('i') ? p : new RegExp(p.source, p.flags + 'i')
  }
  if (typeof p !== 'string') {
    return p
  }
  return stringify(new TokenData(foldTokens(parse(p).tokens), p))
}

function foldTokens (tokens) {
  return tokens.map(token => {
    if (token.type === 'text') {
      return { ...token, value: token.value.toLowerCase() }
    }
    if (token.type === 'group') {
      return { ...token, tokens: foldTokens(token.tokens) }
    }
    return token
  })
}

function removeDuplicateSlashes (path) {
  return path.replace(/\/{2,}/g, '/')
}

// A path-to-regexp parameter or wildcard, e.g. `:id`, `*rest` or `:"my id"`
const PARAM = '[:*](?:[$_\\p{ID_Start}][$\\u200c\\u200d\\p{ID_Continue}]*|"(?:[^"\\\\]|\\\\.)*")'
const LEADING_PARAM = new RegExp('^' + PARAM, 'u')
const TRAILING_PARAM = new RegExp('(?:^|[^\\\\])' + PARAM + '$', 'u')

function joinPrefix (prefix, path) {
  // Match Fastify's own route-prefix join so the Express mount path always
  // lines up with the path find-my-way serves. Both `prefix` and `path` may
  // or may not carry a leading/trailing slash; naively concatenating them
  // yields a mount path that can never match (e.g. `/api//secret` from
  // `/api/` + `/secret`, or `/apisecret` from `/api` + `secret`), letting
  // auth middlewares be silently skipped.
  // An Express path may start with an optional group holding the slash
  // (`{/:lang}/admin`), which is as slash-led as `/admin`.
  const slashLed = path[0] === '/' || path.startsWith('{/')
  if (path === '/' && prefix.length > 0) {
    path = ''
  } else if (slashLed && prefix.endsWith('/')) {
    // The path supplies the separator; drop the prefix's trailing slash.
    return prefix.slice(0, -1) + path
  } else if (!slashLed && !prefix.endsWith('/')) {
    // A mount path with no leading slash would otherwise glue onto the prefix
    // (`/api` + `secret` => `/apisecret`) and never match a slash-led route.
    // Fastify serves a slashless route at exactly that glued path, though, so
    // mount both spellings.
    if (prefix.length === 0) {
      return '/' + path
    }
    // Fastify reads a parameter glued to a parameter (`/:tenant` + `:id`) as
    // a single one, a spelling path-to-regexp rejects.
    const param = TRAILING_PARAM.test(prefix) ? LEADING_PARAM.exec(path) : null
    const glued = param === null ? path : path.slice(param[0].length)
    return [prefix + '/' + path, prefix + glued]
  }
  return prefix + path
}

function prefixMountPath (p, prefix, ignoreDuplicateSlashes) {
  if (typeof p === 'string') {
    const joined = joinPrefix(prefix, encodeMountPath(p))
    if (!ignoreDuplicateSlashes) {
      return joined
    }
    return Array.isArray(joined) ? joined.map(removeDuplicateSlashes) : removeDuplicateSlashes(joined)
  }
  if (p instanceof RegExp) {
    return prefixRegExp(p, prefix)
  }
  /* c8 ignore next */
  return p
}

const ESCAPE_REGEXP = /[.*+?^${}()|[\]\\]/g

// Translate a Fastify route prefix (e.g. `/tenant/:tenantId`, `/a::b`,
// `/user/:id(\\d+)`) into a RegExp source that matches the concrete URLs
// Fastify routes to the plugin. Escaping the prefix wholesale treated `:param`
// as literal text, so RegExp-mounted middleware was skipped for ordinary URLs,
// bypassing auth (GHSA-84w6-xrf3-f8q8).
//
// find-my-way has already routed the request into this plugin, so a prefix
// segment holding a parameter (`:id`, `:id(\\d+)`, `:from-:to`) only needs to
// match one whole segment. Copying a parameter regex into the pattern instead
// would change what its `^` and `$` mean (find-my-way tests it against one
// segment), could make the pattern invalid under the `u` or `v` flag, and lets
// several parameters in one segment backtrack.
function prefixToRegExpSource (prefix) {
  let result = ''
  let segment = ''
  let dynamic = false
  let depth = 0

  const flush = () => {
    const source = dynamic ? '[^\\/]*' : segment.replace(ESCAPE_REGEXP, '\\$&')
    segment = ''
    dynamic = false
    return source
  }

  for (let i = 0; i < prefix.length; i++) {
    const char = prefix[i]

    if (depth > 0) {
      // Skip a parameter regex; find-my-way keeps it within one segment.
      if (char === '\\') {
        i++
      } else if (char === '(') {
        depth++
      } else if (char === ')') {
        depth--
      }
    } else if (char === '/') {
      result += flush() + '\\/'
    } else if (char === ':' && prefix[i + 1] === ':') {
      // `::` is an escaped literal colon in find-my-way.
      segment += ':'
      i++
    } else if (char === ':') {
      dynamic = true
    } else if (char === '(' && dynamic) {
      depth = 1
    } else {
      segment += char
    }
  }

  return result + flush()
}

function prefixRegExp (re, prefix) {
  // Express calls exec() on the mount RegExp directly. With `g` or `y` the
  // match state carries over in lastIndex, so every other request would skip
  // the middleware.
  const flags = re.flags.replace(/[gy]/g, '')
  if (prefix.length === 0) {
    return flags === re.flags ? re : new RegExp(re.source, flags)
  }

  // Join the prefix to the pattern with an optional single slash, so there is
  // exactly one slash at the boundary whether or not the prefix ends with one
  // and whether or not the pattern (or one of its alternatives) starts with
  // one, however that slash is spelled (`\/`, `[/]`, `\x2f`, inside a group).
  // The slash is optional and lazy: a pattern that can match the empty string
  // (`/^(?!\/public)/`) must stop right after the prefix, since Express skips
  // a mount whose match ends in the middle of a path segment. As for a mounted
  // Express router, the prefix ends at a slash or at the end of the path.
  const mountPrefix = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  const escapedPrefix = prefixToRegExpSource(mountPrefix)
  const boundary = escapedPrefix + '(?=\\/|$)\\/??'

  // Every route of a prefixed plugin starts with the prefix, so the pattern is
  // matched against the rest of the path, as Express does for a mounted
  // router. Express only runs a RegExp mount whose match starts the path, so
  // every alternative is matched from the end of the prefix, whether or not it
  // starts with `^`; any other `^` (e.g. inside a group) becomes a lookbehind
  // for the same position. Searching for an unanchored alternative anywhere
  // after the prefix would also take time quadratic in the length of the path.
  const pattern = rewriteAnchors(re.source, flags.includes('v'), '(?<=^' + boundary + ')')
  let source = '^' + boundary + '(?:' + pattern + ')'

  // A route at the prefix itself (`/api` for `get('/')`) leaves nothing after
  // the prefix, where a mounted Express router would test the pattern against
  // '/'. Match the bare prefix when the pattern matches '/'.
  const root = new RegExp(re.source, flags).exec('/')
  if (root !== null && root[0].length <= 1) {
    source = '^' + escapedPrefix + '(?=\\/?$)|' + source
  }
  return new RegExp(source, flags)
}

// Rewrite the `^` assertions of a RegExp source matched from the end of the
// prefix: the `^` that leads a top-level alternative is dropped, and every
// other `^` is replaced with `anchor`. Escapes and character classes are
// skipped, so `\^`, `[^/]` and `[|]` are left alone.
function rewriteAnchors (source, unicodeSets, anchor) {
  let result = ''
  let leading = true
  let depth = 0
  let classDepth = 0

  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    let startsAlternative = false

    if (char === '\\') {
      result += char + source[i + 1]
      i++
    } else if (classDepth > 0) {
      // With the `v` flag, classes nest (`[[a-z]--[aeiou]]`).
      if (char === '[' && unicodeSets) {
        classDepth++
      } else if (char === ']') {
        classDepth--
      }
      result += char
    } else if (char === '[') {
      classDepth = 1
      result += char
    } else if (char === '(') {
      depth++
      result += char
    } else if (char === ')') {
      depth--
      result += char
    } else if (char === '|' && depth === 0) {
      result += char
      startsAlternative = true
    } else if (char === '^') {
      if (!leading) {
        result += anchor
      }
    } else {
      result += char
    }
    leading = startsAlternative
  }

  return result
}

module.exports = fp(fastifyExpress, {
  fastify: '6.x',
  name: '@fastify/express'
})
module.exports.default = fastifyExpress
module.exports.fastifyExpress = fastifyExpress
