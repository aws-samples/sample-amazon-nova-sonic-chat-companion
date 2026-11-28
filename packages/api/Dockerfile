# app/Dockerfile

FROM public.ecr.aws/docker/library/node:23-slim

USER node
WORKDIR /opt/app
COPY srs src 
COPY public public
COPY package.json package.json
RUN npm install
ENV PROD 1
ENV PORT 8080
EXPOSE 8080

HEALTHCHECK CMD curl --fail http://localhost:8080/health

ENTRYPOINT ["npm", "run", "start"]
