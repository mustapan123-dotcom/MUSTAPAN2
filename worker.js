import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { env } from './config/env.js';
import authRoutes from './routes/auth.js';
import catalogRoutes from './routes/catalog.js';
import dashboardRoutes from './routes/dashboard.js';
import operationsRoutes from './routes/operations.js';
import orderRoutes from './routes/orders.js';
import salesRoutes from './routes/sales.js';
import { errorMiddleware } from './lib/http.js';

export function createApp() {
  const app = express();

  app.use(helmet());
  app.use(cors({
    origin: env.APP_ORIGIN === '*' ? true : env.APP_ORIGIN.split(',').map((value) => value.trim()),
    credentials: true
  }));
  app.use(express.json({ limit: '1mb' }));
  app.use(morgan(env.NODE_ENV === 'production' ? 'combined' : 'dev'));

  app.get('/health', (req, res) => {
    res.json({
      ok: true,
      service: 'mustapan-backend-api',
      env: env.NODE_ENV,
      now: new Date().toISOString()
    });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/catalog', catalogRoutes);
  app.use('/api/operations', operationsRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/sales', salesRoutes);
  app.use('/api/dashboard', dashboardRoutes);

  app.use((req, res) => {
    res.status(404).json({
      ok: false,
      error: 'Ruta no encontrada'
    });
  });

  app.use(errorMiddleware);

  return app;
}
