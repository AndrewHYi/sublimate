# Releasing Sublimate

Andrew decides when to publish the first version. Until then the demo installs a reviewed Git commit. The release workflow is manually dispatched on a version tag.

1. Use SemVer to choose the version, update the manifest and lockfile, and merge after CI passes. Record consumer-visible changes in the GitHub release notes.
2. Configure the npm trusted publisher for the GitHub organization or user `AndrewHYi`, repository `sublimate`, workflow `release.yml`, and environment `npm`. Confirm control of the package name and the npm account before the first release. npm may require the package owner to bootstrap a new package before enabling trusted publishing. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
3. Configure the GitHub `npm` environment with release approval. Tag the reviewed revision `v<version>` and dispatch **Publish npm release** on that tag, with its exact version as input. The hosted runner checks the manifest, builds, exercises the package, and requests a short-lived publishing credential through OIDC. Verify the published tarball and provenance on npm.
4. Bump the parent gitlink and demo pin together when promoting a new revision.

## Reading the loopback benchmark

`npm run bench` uploads a 36 MiB file and three concurrent 36 MiB files in Chromium. Each case discards one warmup and reports the median of three runs. The timing includes browser file creation and backend completion. Browser instrumentation counts active XHR bodies, including queued sockets. CI enforces the part, byte, signing-call and compressed size budgets. Pull requests display results for both revisions on one runner. Throughput is descriptive.
