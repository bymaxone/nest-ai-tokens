# The images the end-to-end suites start, pinned by digest. This file is never built: it is the one place
# that names them. The Testcontainers fixtures read it, the workflows pre-pull from it, and Dependabot's
# docker ecosystem bumps the tag and the digest here together. Each digest is the multi-architecture index,
# so the same pin resolves on an amd64 runner and on an arm64 workstation.
FROM postgres:16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a AS postgres
FROM redis:7@sha256:19f8c410eb398a34e767a57c9fd37cb9fb6e8c7b34439db8e8b856d861c10669 AS redis
