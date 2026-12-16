FROM docker.io/library/node:22-slim
RUN npm install --registry=https://registry.npmjs.org/ --allow-scripts=@officecli/officecli -g @ibm/bob
WORKDIR /app
COPY package.json server.js analyzer.js ./
COPY public ./public
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
USER node
CMD ["node", "server.js"]
