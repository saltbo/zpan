# Roadmap

What ZPan plans to build, and for whom. Each item names an outcome. How it is built is decided in its issue when the work starts. Shipped work is in [CHANGELOG.md](CHANGELOG.md).

## Next

- **Desktop sync foundation**: give desktop sync clients what they need from the server, such as registered devices, a change feed and a conflict model, so clients built outside this repository can keep a folder in sync. [#812](https://github.com/saltbo/zpan/issues/812)
- **Upload placement**: let an administrator choose which storage backend receives an upload, by space and by file type. [#816](https://github.com/saltbo/zpan/issues/816)
- **Richer white-label**: let Pro sites choose corner radius, depth, button shape and the sign-in background. [#804](https://github.com/saltbo/zpan/issues/804)
- **Media library corrections**: let an editor fix or clear a wrong movie or show match, and list sidecar subtitles in the library index. [#806](https://github.com/saltbo/zpan/issues/806), [#807](https://github.com/saltbo/zpan/issues/807)

## Later

- **Webhooks**: send ZPan events to outside systems. [#814](https://github.com/saltbo/zpan/issues/814)
- **Music players**: play music stored in ZPan from Subsonic and Navidrome clients. [#815](https://github.com/saltbo/zpan/issues/815)
- **Shared storage for copies**: let copies across spaces on the same storage share one object instead of duplicating bytes. [#811](https://github.com/saltbo/zpan/issues/811)
- **Enterprise identity and governance**: SAML, LDAP and SCIM, custom roles and retention, built only if demand is real. [#813](https://github.com/saltbo/zpan/issues/813)
- **Native clients**: macOS, Windows, Linux and mobile apps, each in its own repository, built on the sync foundation.
