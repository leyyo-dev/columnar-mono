import './guard.ts';

export {
  COLUMNAR_SNOWFLAKE_CONFIG,
  ColumnarSnowflakeConfig,
  type ColumnarSnowflakeOptions,
} from './config/snowflake.config.ts';
export {
  ColumnarSnowflake,
  ColumnarSnowflakeSetup,
  type ColumnarSnowflakeNative,
} from './snowflake.ts';
// The only snowflake-sdk of the process; applications import it from here.
export { default as snowflake } from 'snowflake-sdk';
