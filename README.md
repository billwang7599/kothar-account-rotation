# Kothar Account switching

The Account switching extension for [Kothar](https://github.com/billwang7599/kothar), a desktop app for running coding agents.

At a usage limit, a turn moves to the engine’s next saved account, then to the next model in the chat’s list that runs
on another engine. Turning it on is all it takes: there's no second switch.

## Settings

- **The accounts to rotate through,** in order, on its Settings page. Drag them to change the order. Every signed-in account
  takes part unless you turn it off there. One that hit its limit is skipped until it resets, also after a restart, or
  until a turn finishes on it.
- **Then move to the next model in the list** (on by default): once every account on an engine has hit its limit, carry on
  with the next model in Settings → Engines → Models that runs on another engine, until the limit resets.

It never moves to an account or engine that's still at its limit. When all of them are, the chat says so once and waits;
it carries on at the first reset.

To let a usage limit stop the turn instead, turn the extension off.

## Installing it

In Kothar 0.6.0 or later, open Settings → Marketplace, turn on Community extensions, install Account switching and
restart Kothar.
It's a community extension: it uses only Kothar's public
[extension API](https://github.com/billwang7599/kothar/blob/main/packages/extension-api/index.ts), the same one
anyone's extension uses. `manifest.json` lists everything it does through that API (`uses`), and Kothar shows that
list before you turn it on.

Account switching used to come with Kothar. An install from then is offered it once, with an Install button, and
everything it saved (its settings and its files in Kothar's folder) is picked up again as it was.

## Working on it

You need Node 26 or later.

```sh
npm install
npm run kothar      # fetches Kothar's source at the ref in .kothar-ref into ./kothar (or set KOTHAR_DIR)
npm run typecheck   # against Kothar's extension API
npm test            # on Kothar's own core and its fake engine; no real models
npm run build       # bundles src/ into main.mjs
npm run check       # checks main.mjs and manifest.json with Kothar's own checks
```

The tests start Kothar's core with this extension, as Kothar runs it. They never call a real model or engine.

To try a change in Kothar, build it, copy `manifest.json` and `main.mjs` into `<Kothar's folder>/community/account-rotation/`,
and restart Kothar.

## Releases

Bump `version` in `manifest.json`, then push a tag of the same version (`v1.2.1` for `1.2.1`). The release workflow
typechecks, tests, builds and checks, then publishes `manifest.json` and `main.mjs` as the release's assets, the
Marketplace's release format. Kothar offers the new version as an update; it never checks GitHub on its own.

## License

MIT. Kothar itself is under its own license.
