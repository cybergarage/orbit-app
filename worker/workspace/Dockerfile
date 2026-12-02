FROM node:22-bookworm-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c
LABEL org.cybergarage.orbit-app.workspace-runner="1"
LABEL org.cybergarage.orbit-app.workspace-edit-observer="1"

COPY workspace-mutation.mjs /opt/workspace-mutation.mjs
COPY workspace-edit-observer.mjs /opt/workspace-edit-observer.mjs
# Keep both image-owned scripts readable by USER node regardless of checkout modes.
RUN chmod 0444 /opt/workspace-mutation.mjs /opt/workspace-edit-observer.mjs

ENV HOME=/tmp/worker-home
USER node
WORKDIR /workspace
ENTRYPOINT ["node", "/opt/workspace-mutation.mjs"]
