let request = 0;
let waitingBotId: string | null = null;

export function replaceBotWorkRequest(botId: string | null): void {
  if (botId === null || botId !== waitingBotId) request += 1;
  waitingBotId = botId;
}

export function isWaitingForBotWork(botId: string): boolean {
  return waitingBotId === botId;
}

export function currentBotWorkRequest(): number {
  return request;
}
