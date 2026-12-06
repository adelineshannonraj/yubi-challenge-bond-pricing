FROM node:22.16.0-alpine

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY data ./data
COPY src ./src
COPY tests ./tests

ENV NODE_ENV=production
EXPOSE 3000

CMD ["npm", "start"]
