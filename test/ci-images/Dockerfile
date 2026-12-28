# The images the end-to-end suites start, pinned by digest. This file is never built: it is the one place
# that names them. The Testcontainers fixtures read it, the workflows pre-pull from it, and Dependabot's
# docker ecosystem bumps the tag and the digest here together. Each digest is the multi-architecture index,
# so the same pin resolves on an amd64 runner and on an arm64 workstation.
FROM postgres:16@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084 AS postgres
FROM redis:7@sha256:19f8c410eb398a34e767a57c9fd37cb9fb6e8c7b34439db8e8b856d861c10669 AS redis
