# @fastify/express

[![CI](https://github.com/fastify/fastify-express/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/fastify/fastify-express/actions/workflows/ci.yml)
[![NPM version](https://img.shields.io/npm/v/@fastify/express.svg?style=flat)](https://www.npmjs.com/package/@fastify/express)
[![neostandard javascript style](https://img.shields.io/badge/code_style-neostandard-brightgreen?style=flat)](https://github.com/neostandard/neostandard)

This plugin adds full [Express](https://expressjs.com) compatibility to Fastify, it exposes the same `use` function of Express, and it allows you to use any Express middleware or application.<br/>

<table>
  <tbody>
    <tr>
      <td rowspan="2"><b>Note</b></td>
      <td><b>This plugin should not be used as a long-term solution, it aims to help you have a smooth transition from Express to Fastify, but you should migrate your Express specific code to Fastify over time.</b></td>
    </tr>
    <tr>
      <td><b>Since <a href="https://github.com/expressjs/express/issues/2761">Express does not support Node.js core HTTP/2 module</a>, this plugin does not support HTTP/2 either.</b></td>
    </tr>
  <tbody>
</table>

## Install
```
npm i @fastify/express
```

### Compatibility
| Plugin version | Fastify version |
| ---------------|-----------------|
| `>=5.x`        | `^6.x`          |
| `^4.x`         | `^5.x`          |
| `>=2.x <4.x`   | `^4.x`          |
| `^1.x`         | `^3.x`          |
| `^0.x`         | `^2.x`          |


Please note that if a Fastify version is out of support, then so are the corresponding versions of this plugin
in the table above.
See [Fastify's LTS policy](https://github.com/fastify/fastify/blob/main/docs/Reference/LTS.md) for more details.

## Usage
Register the plugin and start using your Express middlewares.
```js
const Fastify = require('fastify')

async function build () {
  const fastify = Fastify()
  await fastify.register(require('@fastify/express'))
  // do you know we also have cors support?
  // https://github.com/fastify/fastify-cors
  fastify.use(require('cors')())
  // express.Application is also accessible
  fastify.express.disabled('x-powered-by') // true
  return fastify
}

build()
  .then(fastify => fastify.listen({ port: 3000 }))
  .catch(console.log)
```

### Add a complete application

You can register an entire Express application and make it work with Fastify. Remember, `@fastify/express` is just `express` under the covers and requires the same body parsers as you'd use in `express`.

```js
// index.js
const fastify = require('fastify')()
const express = require('express')
const router = express.Router()

router.use(function (req, res, next) {
  res.setHeader('x-custom', true)
  next()
})

router.get('/hello', (req, res) => {
  res.status(201)
  res.json({ hello: 'world' })
})

router.get('/foo', (req, res) => {
  res.status(400)
  res.json({ foo: 'bar' })
})

router.patch('/bar', (req, res) => {
  if (!req.body || Object.keys(req.body).length === 0) {
    res.status(400)
    res.json({ msg: 'no req.body'})
  } else {
    res.status(200)
    res.json(req.body)
  }
})

router.use('*', (req, res) => {
  res.status(404)
  res.json({ msg: 'not found'})
})

fastify.register(require('@fastify/express'))
  .after(() => {
    fastify.use(express.urlencoded({extended: false})) // for Postman x-www-form-urlencoded
    fastify.use(express.json())

    fastify.use(router)
  })

fastify.listen({ port: 3000 }, console.log)
```

#### Testing Your App
Run `node index.js` to start your server. Then run the following commands to ensure your server is working. Use the optional `-v` flag in curl for verbose output.

```bash
me@computer ~ % curl -X GET http://localhost:3000/hello
{"hello":"world"}%
me@computer ~ % curl -X GET http://localhost:3000/foo
{"foo":"bar"}%
me@computer ~ % curl -X GET http://localhost:3000/bar
{"msg":"not found"}%
me@computer ~ % curl -X PATCH -H 'content-type:application/json' http://localhost:3000/bar
{"msg":"no req.body"}%
me@computer ~ % curl -X PATCH -H 'content-type:application/json' -d '{"foo2":"bar2"}' http://localhost:3000/bar
{"foo2":"bar2"}%
```

### Encapsulation support

The encapsulation works as usual with Fastify, you can register the plugin in a subsystem and your express code will work only inside there, or you can declare the express plugin top level and register a middleware in a nested plugin, and the middleware will be executed only for the nested routes of the specific plugin.

As with Fastify hooks, a middleware also runs for the routes of the plugins already registered in the instance where `use()` is called, for example after `await fastify.register(plugin)`.

*Register the plugin in its own subsystem:*
```js
const fastify = require('fastify')()

fastify.register(subsystem)

async function subsystem (fastify, opts) {
  await fastify.register(require('@fastify/express'))
  fastify.use(require('cors')())
}
```

*Register a middleware in a specific plugin:*
```js
const fastify = require('fastify')()

fastify
  .register(require('@fastify/express'))
  .register(subsystem)

async function subsystem (fastify, opts) {
  fastify.use(require('cors')())
}
```

#### Express routes inside a plugin

A middleware registered in a plugin runs only for the requests that Fastify routes to that plugin: its own routes and its own not-found handler. A route that exists only in Express, such as one defined in an Express app or router passed to `use()`, matches no Fastify route, so Fastify sends the request to the not-found handler of the root instance and the plugin's Express code never runs.

To serve Express routes from a plugin, give the plugin a prefix and its own not-found handler:

```js
const fastify = require('fastify')()
const express = require('express')

const app = express()
app.get('/hello', (req, res) => {
  res.json({ hello: 'world' })
})

await fastify.register(require('@fastify/express'))

fastify.register(async function (instance) {
  instance.use('/', app)
  instance.setNotFoundHandler((request, reply) => {
    reply.code(404).send({ message: 'Not found' })
  })
}, { prefix: '/legacy' })
```

`GET /legacy/hello` is answered by Express, and any other URL under `/legacy` that Express does not handle goes to the plugin's not-found handler.

- Mount the app with `instance.use('/', app)`, not `instance.use(app)`: only an explicit path gets the plugin prefix, so with `use(app)` Express sees `/legacy/hello` and the app's `/hello` route does not match.
- The prefix is required. A plugin without a prefix shares the not-found handler of the root instance, so it cannot set its own when the root (or another plugin without a prefix) already has one. To serve Express routes without a prefix, call `use()` on the root instance instead.

### Hooks and middleware

Every registered middleware will be run during the `onRequest` hook phase, so the registration order is important.
Take a look at the [Lifecycle](https://fastify.dev/docs/latest/Reference/Lifecycle/) documentation page to understand better how every request is executed.

```js
const fastify = require('fastify')()

fastify
  .register(require('@fastify/express'))
  .register(subsystem)

async function subsystem (fastify, opts) {
  fastify.addHook('onRequest', async (req, reply) => {
    console.log('first')
  })

  fastify.use((req, res, next) => {
    console.log('second')
    next()
  })

  fastify.addHook('onRequest', async (req, reply) => {
    console.log('third')
  })
}
```

### Restrict middleware execution to a certain path(s)

If you need to run a middleware only under certain path(s), just pass the path as the first parameter to use and you are done!

```js
const fastify = require('fastify')()
const path = require('node:path')
const serveStatic = require('serve-static')

fastify
  .register(require('@fastify/express'))
  .register(subsystem)

async function subsystem (fastify, opts) {
  // Single path
  fastify.use('/css', serveStatic(path.join(__dirname, '/assets')))

  // Wildcard path
  fastify.use('/css/*', serveStatic(path.join(__dirname, '/assets')))

  // Multiple paths
  fastify.use(['/css', '/js'], serveStatic(path.join(__dirname, '/assets')))
}
```

> **Note:** In prefixed plugins, `@fastify/express` rewrites string, array, and
> RegExp mount paths to include the prefix. A RegExp path is matched against
> the rest of the URL after the prefix, as Express does for a mounted router:
> Express only runs a RegExp mount whose match starts the path, so the pattern
> must match from the end of the prefix, whether or not it starts with `^`, and
> a `^` inside a group (e.g., `/(?:^\/a|^\/b)/`) also anchors there. The `g` and
> `y` flags are dropped from RegExp mount paths, since they make matching stateful.

> **Note:** A middleware passed to `use()` without a path, such as an Express
> `Router`, is not mounted at the prefix of a prefixed plugin: it sees the whole
> URL, prefix included, so `router.use('/admin', auth)` does not run for
> `/v1/admin` in a plugin registered with `{ prefix: '/v1' }`. To make the
> paths in the router relative to the prefix, like the routes of the plugin,
> pass `'/'` as the path: `fastify.use('/', router)`.

> **Note:** Mount paths use the Express path syntax, which differs from the
> Fastify route syntax. In a mount path a parameter name ends at the first
> character that cannot be part of an identifier, while in a Fastify route it
> ends only at `/`, `-`, `.` or `(`. For example, `/map/:lat,:lng` has two
> parameters in a mount path but a single one, named `lat,:lng`, in a Fastify
> route, so a middleware mounted there does not run for `/map/anything`, which
> the route matches. Separate parameters with `/`, `-` or `.` in paths used for
> both.

> **Note:** With `routerOptions.ignoreTrailingSlash`, `/admin/` is routed to the
> `/admin` route, but Express matches mount paths against the URL as sent. A
> string mount path matches both, but a `RegExp` mount path anchored with `$`,
> such as `/^\/admin$/`, does not match `/admin/`, as in Express. End the
> pattern with `(?=\/|$)` instead, as in `/^\/admin(?=\/|$)/`.

> **Note:** With case-insensitive routing (`routerOptions.caseSensitive: false`),
> the request path is lowercased while Express matches path-scoped middleware,
> to mirror the router. Two consequences: middleware sees the lowercased path in
> `req.url` and in Express `req.params` (the original is kept on
> `req.originalUrl`, and route handlers see the original spelling), so avoid
> relying on case-sensitive path data in middleware in this mode, for example
> `serveStatic` on a case-sensitive filesystem; and mount paths match every
> spelling: the text of a string mount path is lowercased as the request path
> is (parameter names keep their case), and `RegExp` mount paths are matched
> case-insensitively (the `i` flag is added). A matcher that still matches
> case-sensitively, such as a `RegExp` mount path without the `i` flag or a
> `Router({ caseSensitive: true })` inside an Express application passed to
> `use()`, would skip the request, so a request it would match in the route's
> own spelling fails with a 500 instead.

### Wrap Express req in Proxy

It is possible to wrap the Express request object in a Proxy by passing `createProxyHandler` function to generate the Proxy handler. The function will receive the Fastify request object as the first parameter.

For example, using Proxy to expose something from Fastify request into the Express request.

```js
fastify.decorateRequest('welcomeMessage', 'Hello World');
fastify.register(expressPlugin, {
  createProxyHandler: fastifyRequest => ({
    get (target, prop) {
      if (prop === 'welcomeMessage') {
        return fastifyRequest[prop]
      }

      return target[prop]
    }
  })
})
```

## TypeScript support

To use this module with TypeScript, make sure to install `@types/express`.

You will need to add `"types": ["@fastify/express"]` to your tsconfig.json file when using `require` to import the plugin.

## Middleware alternatives

Fastify offers some alternatives to the most commonly used middleware:

| Express Middleware | Fastify Plugin |
| ------------- |---------------|
| [`helmet`](https://github.com/helmetjs/helmet) | [`@fastify/helmet`](https://github.com/fastify/fastify-helmet) |
| [`cors`](https://github.com/expressjs/cors) | [`@fastify/cors`](https://github.com/fastify/fastify-cors) |
| [`serve-static`](https://github.com/expressjs/serve-static) | [`@fastify/static`](https://github.com/fastify/fastify-static) |

## Troubleshooting

### POST request with body hangs up

[body-parser](https://github.com/expressjs/body-parser) library incompatible with `fastify-express`, when you have `fastify` routes and any `express` middlewares.
Any POST requests with **body**, which `body-parser` will try to parse, will hang up.

Example application:

```js
const Fastify = require('fastify')
const Express = require('express')
const expressPlugin = require('@fastify/express')
const bodyParser = require('body-parser')

const fastify = Fastify()
const express = Express()

express.use(bodyParser.urlencoded({ extended: false }))

await fastify.register(expressPlugin)

fastify.use(express)

// this route will never reply
fastify.post('/hello', (req, reply) => {
  return { hello: 'world' }
})
```

For this case, you need to remove `body-parser`, install `@fastify/formbody` and change `@fastify/express` options:


```js
const Fastify = require('fastify')
const Express = require('express')
const expressPlugin = require('@fastify/express')
const fastifyFormBody = require('@fastify/formbody')

const fastify = Fastify()
const express = Express()

await fastify.register(fastifyFormBody)
await fastify.register(expressPlugin, {
  // run express after `@fastify/formbody` logic
  expressHook: 'preHandler'
})

fastify.use(express)

// it works!
fastify.post('/hello', (req, reply) => {
  return { hello: 'world' }
})
```

## License

Licensed under [MIT](./LICENSE).<br/>
[`express` license](https://github.com/expressjs/express/blob/master/LICENSE)
