# Dev con recarga en caliente. Instala como workspace desde la raíz (como la imagen de
# prod) para que packages/shared resuelva sus dependencias desde /app/node_modules.
FROM node:20-slim

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/developer/package.json ./packages/developer/
COPY packages/shared/package.json ./packages/shared/
RUN npm install --workspace=@kiba/developer

COPY packages/shared ./packages/shared
COPY packages/developer ./packages/developer
WORKDIR /app/packages/developer

EXPOSE 5174

CMD ["npm", "run", "dev"]
