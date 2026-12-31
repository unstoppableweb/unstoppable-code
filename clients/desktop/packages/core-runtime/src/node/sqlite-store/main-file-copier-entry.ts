import { runMainFileCopierProcess } from './main-file-copier-child';

/*
 * The plain-Node copier script (CAN-7173 recovery). A plain-Node host build
 * bundles this entry as one file and defines its sha256; the plain-Node
 * launcher checks that hash before each launch.
 */
runMainFileCopierProcess(process.argv.slice(2));
