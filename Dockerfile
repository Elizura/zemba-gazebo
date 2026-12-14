# Zemba Gazebo: public website + waiter tool + admin site, one small container.
# The app code is the same as the Cloudflare Worker's (worker/src); server/ runs it on Node with SQLite.
FROM node:22-alpine
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATABASE_PATH=/data/zemba.sqlite \
    PUBLIC_SITE_DIR=/app/site
WORKDIR /app
COPY worker/package.json worker/package.json
COPY worker/src worker/src
COPY worker/public worker/public
COPY worker/migrations worker/migrations
COPY server/package.json server/sqlite-d1.js server/server.js server/
COPY index.html site/index.html
COPY photos site/photos
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8787/api/health || exit 1
CMD ["node", "server/server.js"]
