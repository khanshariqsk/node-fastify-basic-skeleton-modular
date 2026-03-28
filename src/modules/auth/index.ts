import type { FastifyPluginAsync } from "fastify";
import authRoutes from "./routes/auth.routes";

const authModule: FastifyPluginAsync = async (app) => {
  await app.register(authRoutes);
};

export default authModule;
