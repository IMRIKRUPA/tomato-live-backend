import dotenv from 'dotenv';
import { BaseEnv, parseBaseEnv } from '@tomato-live/shared';

dotenv.config({ path: '../../.env' });
dotenv.config();

export const env: BaseEnv = parseBaseEnv(process.env);
