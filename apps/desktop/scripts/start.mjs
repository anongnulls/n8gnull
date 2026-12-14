#!/usr/bin/env node
import { launchDesktop } from "./launch.mjs";

await launchDesktop({ development: false, args: process.argv.slice(2) });
