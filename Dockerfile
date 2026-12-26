FROM node:22-slim
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
ENV DATA_DIR=/data POS_TZ=Asia/Kolkata PORT=3000 NODE_ENV=production
VOLUME /data
EXPOSE 3000
CMD ["node", "server.js"]
