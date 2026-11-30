// Run as a child process so a test file that sets WEB_PLANE_RUNTIME_DIR before
// importing lib/ does not get config.js evaluated early through its helpers.
import { writePatchedAgentBrowserClient } from '../../lib/agent-browser.js';

writePatchedAgentBrowserClient(process.argv[2]);
