# syntax=docker/dockerfile:1
#
# AUDIT OS — API image.
#
# Two targets are built from these stages:
#   `runtime`   — the API itself: production dependencies plus compiled JS.
#   `toolchain` — full dependencies plus sources, used by the one-shot
#                 `migrate` service to run `prisma db push` and the seed.
#                 Those need the Prisma CLI and tsx, which are devDependencies
#                 and therefore absent from `runtime` on purpose.
#
# Debian slim rather than Alpine: Prisma's query engine, `sharp` and
# `tesseract.js` all ship prebuilt glibc binaries, and matching them beats
# rebuilding three native toolchains against musl.

FROM node:20-bookworm-slim AS base
# Prisma's query engine links against OpenSSL; the slim image does not carry it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# ── Dependencies ──────────────────────────────────────────────────────────
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

# ── Build: generate the Prisma client, then compile TypeScript ────────────
FROM deps AS build
COPY prisma ./prisma
RUN npx prisma generate
COPY tsconfig.json vitest.config.ts ./
COPY src ./src
# `npm run build`, not a bare `tsc`: the script also copies prisma/sql beside
# the compiled output, and the Task invariants loader reads it from there.
RUN npm run build

# ── Toolchain: schema push + seed ─────────────────────────────────────────
# Runs to completion and exits; the API waits on it via depends_on.
FROM build AS toolchain
ENV NODE_ENV=development
# The legacy-Books drop runs first: the old native ledger's tables are gone
# from the schema, and `db push` refuses to drop tables that hold data. It
# names those 23 tables only and is a no-op once they are gone.
# Then the client-books money columns are widened int4 -> int8 (safe-push
# refuses type changes by design); idempotent, a no-op once they are bigint.
# Then the GST-branch rule changes (two one-per-client unique indexes dropped;
# no rows removed); idempotent.
CMD ["sh", "-c", "npx prisma db execute --schema prisma/schema.prisma --file prisma/sql/drop-legacy-books.postgresql.sql && npx prisma db execute --schema prisma/schema.prisma --file prisma/sql/widen-paise-bigint.postgresql.sql && npx prisma db execute --schema prisma/schema.prisma --file prisma/sql/gst-branches.postgresql.sql && npx tsx prisma/safe-push.ts && npx tsx prisma/seed.ts && npx tsx prisma/setup-owners.ts"]

# ── Runtime ───────────────────────────────────────────────────────────────
FROM base AS runtime
ENV NODE_ENV=production
# The binaries Tools shells out to (AUDIT_OS_TOOLS.md §10.1). Runtime only —
# the build and migrate stages never run them:
#   qpdf                       Unlock PDF (every AES variant)
#   ghostscript                Compress PDF; Unlock fallback
#   poppler-utils              page thumbnails, OCR rasters (pdftoppm)
#   libreoffice writer + calc  Word → PDF, Excel → PDF (headless soffice)
#   fonts-dejavu/liberation    so converted documents keep readable glyphs
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      qpdf ghostscript poppler-utils \
      libreoffice-writer-nogui libreoffice-calc-nogui \
      fonts-dejavu-core fonts-liberation \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# The generated client comes ACROSS from the build stage rather than being
# regenerated here: `prisma generate` needs the Prisma CLI, which is a
# devDependency this stage deliberately does not install. Same base image, so
# the engine binaries match.
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
# dist already carries prisma/sql — the build script copies it beside the
# compiled loader, which is where task invariants.ts resolves it from.
COPY --from=build /app/dist ./dist
COPY prisma/schema.prisma ./prisma/schema.prisma
# PDF generation (invoice / quotation / engagement) reads the firm logo from
# disk when the layout config points at a public path like `/jns-logo-tight.png`.
# Bake the same asset the web bundle serves so downloaded PDFs match the preview.
COPY assets ./assets

# Uploaded files land under ./uploads (resolved from the working directory by
# the storage adapters), so that path is a volume in compose.
RUN mkdir -p uploads && chown -R node:node /app
USER node

EXPOSE 4000
# The API answers /api/health without a session, which is what this checks.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:4000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/src/index.js"]
