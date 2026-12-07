#!/usr/bin/env node
import { mainRestApi } from "./main";
import { createNodeStandardIo } from "@vrtmrz/livesync-commonlib/node";
import { writeStderrLine } from "@/apps/cli/cliOutput";

const standardIo = createNodeStandardIo();

mainRestApi(standardIo).catch((error) => {
    writeStderrLine(standardIo, `[Fatal Error]`, error);
    process.exit(1);
});
