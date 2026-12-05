FROM mcr.microsoft.com/playwright:v1.65.2-jammy

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .

EXPOSE 3001
ENV PORT=3001
CMD ["node", "server.js"]
