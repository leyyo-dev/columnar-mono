import './guard.ts';

export { SnowflakeDatabase, SnowflakeSetup, type SnowflakeSetupOptions } from './snowflake.ts';
// The only snowflake-sdk of the process; applications import it from here.
export { default as snowflake } from 'snowflake-sdk';
