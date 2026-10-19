# Dev con recarga en caliente. Instala como workspace desde la raíz (como la imagen de
# prod) para que packages/shared resuelva sus dependencias desde /app/node_modules.
# slim (glibc), no alpine (musl): la dep nativa transitiva `usb` (stellar-wallets-kit →
# trezor) trae prebuilds solo para glibc; en musl exige toolchain completa para compilar.
FROM node:20-slim

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/dashboard/package.json ./packages/dashboard/
COPY packages/shared/package.json ./packages/shared/
RUN npm install --workspace=@kiba/dashboard

COPY packages/shared ./packages/shared
COPY packages/dashboard ./packages/dashboard
WORKDIR /app/packages/dashboard

EXPOSE 5173

CMD ["npm", "run", "dev"]
