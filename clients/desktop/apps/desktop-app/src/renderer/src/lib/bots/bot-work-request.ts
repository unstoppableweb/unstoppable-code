let request = 0;
let waitingBotId: string | null = null;

export function replaceBotWorkRequest(botId: string | null): number {
  request += 1;
  waitingBotId = botId;
  return request;
}

export function isWaitingForBotWork(botId: string): boolean {
  return waitingBotId === botId;
}

export function currentBotWorkRequest(): number {
  return request;
}
