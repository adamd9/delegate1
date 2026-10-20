import type { Application, Request, Response } from 'express';
import { configService } from '../../config';
import { getRealtimeVoiceModel } from '../../voice/voiceConfig';

// Proxy route for OpenAI Realtime session token generation.
// Keeps the API key server-side; browser never sees it.
export function registerOpenAiSessionRoute(app: Application) {
  app.get('/api/session', async (_req: Request, res: Response) => {
    try {
      const apiKey = configService.get('OPENAI_API_KEY');
      if (!apiKey) {
        res.status(500).json({ error: 'Server configuration error', message: 'OPENAI_API_KEY is not set' });
        return;
      }

      const response = await fetch('https://api.openai.com/v1/realtime/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: getRealtimeVoiceModel(),
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        res.status(response.status).json(data);
        return;
      }
      res.json(data);
    } catch (err: any) {
      console.error('[/api/session] Error:', err?.message || err);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });
}
