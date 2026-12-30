import { Handler } from "../http";

/**
 * The router awaits every handler and turns a rejection into an error
 * response, so this only has to pass the promise through.
 */
export const asyncHandler = (fn: Function): Handler => (req, res) => fn(req, res);
