/**
 * Integration global setup: use AYEPI_POSTGRES_URL when set, otherwise start a postgres:16 container
 * (testcontainers, needs Docker). The URL reaches the tests through `inject('postgresUrl')`.
 */
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import type { GlobalSetupContext } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
  }
}

let container: StartedTestContainer | null = null;

export async function setup({ provide }: GlobalSetupContext): Promise<void> {
  let url = process.env.AYEPI_POSTGRES_URL;
  if (!url) {
    container = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_PASSWORD: 'ayepi' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();
    url = `postgres://postgres:ayepi@${container.getHost()}:${container.getMappedPort(5432)}/postgres`;
  }
  provide('postgresUrl', url);
}

export async function teardown(): Promise<void> {
  await container?.stop();
}
