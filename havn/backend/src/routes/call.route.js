import express from "express";
import { getIceConfig, getIceServers } from "../controller/call.controller.js";
import { protectRoute } from "../middleware/auth.middleware.js";

const router = express.Router();
router.get("/ice-servers", protectRoute, getIceServers);
router.get("/ice-config", protectRoute, getIceConfig);
export default router;
