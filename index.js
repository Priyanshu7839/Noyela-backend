import express from 'express'
import { createServer } from "node:http";
import cors from 'cors'
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import faceanalysisRoutes from './faceanalysis.route.js'
import scansRoutes from './src/routes/scans.js'
import usersRoutes from './src/routes/users.js'
import { createAuthApp } from './src/routes/auth.js'
import { createMirrorsApp } from './src/routes/mirrors.js'
import { insecureUserIdAllowed, warnInsecureUserId } from './src/services/requireUser.js'
import { createPreorderApp } from './Preorder/routes.js'
import { registerConversationSocket } from './src/ws/conversationSocket.js'
import { registerNormalConversationSocket } from './src/ws/normalConversationSocket.js'
import "dotenv/config";


const app = express();
app.use(cookieParser());

const corsOptions = {
  origin: [
    'https://www.demo.noyela.com',
    'https://demo.noyela.com',
    'https://www.noyela.com',
    'https://noyela.com',
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:3000',
    'https://localhost',
    'capacitor://localhost'
  ],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Preorder-Key'],
};

app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));

app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));





app.use("/api", faceanalysisRoutes);
app.use("/api/scans", scansRoutes);
app.use("/api/users", usersRoutes);
app.use("/api/auth", createAuthApp());
app.use("/api/mirrors", createMirrorsApp());
app.use("/api/preorders", createPreorderApp());
const PORT = 8002

const server = createServer(app);
registerConversationSocket(server);
registerNormalConversationSocket(server);
server.listen(PORT,()=>{
    console.log(`Server Started at port ${PORT}`);
    if (insecureUserIdAllowed()) warnInsecureUserId();
})
