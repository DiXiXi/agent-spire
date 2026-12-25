#!/usr/bin/env node
'use strict';

// AgentSpire entry point. One shot: print, act, exit.
// Exit code 0 = success, 1 = failure.

const cli = require('../src/cli');

process.exitCode = cli.run(process.argv.slice(2));
