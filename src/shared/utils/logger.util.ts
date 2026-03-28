import { env } from "../../config/env.config";

export const createLoggerConfig = () => {
  const logLevel = env.logLevel || (env.isProd ? "info" : "debug");

  // Pretty logs for local work.
  if (!env.isProd) {
    return {
      level: logLevel,
      transport: {
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "HH:MM:ss.l",
          ignore: "pid,hostname",
        },
      },
    };
  }

  // JSON logs to stdout for cluster/process managers.
  return {
    level: logLevel,
    base: {
      env: env.nodeEnv,
      pid: process.pid,
    },
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "headers.authorization",
        "headers.cookie",
      ],
      censor: "[REDACTED]",
    },
  };
};

export const loggerConfig = createLoggerConfig();
