import { AppController } from './app.controller';

describe('AppController', () => {
  it('reports a healthy status with uptime', () => {
    const controller = new AppController();
    const health = controller.getHealth();
    expect(health.status).toBe('ok');
    expect(typeof health.uptime).toBe('number');
  });
});
