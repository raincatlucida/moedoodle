FROM ghcr.io/cirruslabs/flutter:3.41.0 AS web-builder
WORKDIR /app
COPY pubspec.yaml pubspec.lock ./
RUN flutter pub get
COPY . .
RUN flutter build web --release

FROM dart:stable AS server-runtime
WORKDIR /app
COPY server/pubspec.yaml server/pubspec.lock ./server/
RUN cd server && dart pub get
COPY server/ ./server/
COPY --from=web-builder /app/build/web ./build/web
RUN mkdir -p /app/data
ENV PORT=8080
ENV DB_PATH=/app/data/moewdoodle.db
EXPOSE 8080
CMD ["dart", "run", "server/bin/server.dart"]
