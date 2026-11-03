import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: {
    environment: 'node',
    env: {
      SPI_GATEWAY: 'fixture',
      SPI_DATA_DIR: path.resolve(process.cwd(), '../../.vitest-data'),
      NODE_ENV: 'test',
      SPI_OPERATOR_PASSWORD: '',
    },
  },
});
