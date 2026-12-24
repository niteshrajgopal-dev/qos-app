FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY scripts/route-approval-server.ts scripts/
COPY src/lib/platform/route-approval-broker.ts src/lib/platform/route-approval-transport.ts src/lib/platform/
RUN npm run build:route-approval-service
# Retain only the external packages imported by this service and their locked dependencies.
RUN node -e 'const fs=require("fs"),p=require("./package.json");fs.writeFileSync("package.json",JSON.stringify({private:true,dependencies:Object.fromEntries(["@azure/identity","jose","postgres","zod"].map(k=>[k,p.dependencies[k]]))}))' \
 && npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist/route-approval-server.cjs ./dist/
COPY .github/route-approval-dev/standby.cjs ./
ENV NODE_ENV=production PORT=8080 QOS_ENVIRONMENT=dev
USER node
EXPOSE 8080
CMD ["node", "standby.cjs"]
