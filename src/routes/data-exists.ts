import { PathInfo } from 'acebase-core';
import { RouteInitEnvironment, RouteRequest } from '../shared/env';
import { sendUnauthorizedError, sendUnexpectedError } from '../shared/error';

export type RequestQuery = null;
export type RequestBody = null;
export type ResponseBody = { exists: boolean };
export type Request = RouteRequest<RequestQuery, RequestBody, ResponseBody>;

export const addRoute = (env: RouteInitEnvironment) => {

    env.router.get(`/exists/${env.db.name}/*`, async (req: Request, res) => {
        // Exists query
        const path = PathInfo.get(req.path.slice(env.db.name.length + 9)).path;
        const access = await env.rules.isOperationAllowed(req.user, path, 'exists', { context: req.context });
        if (!access.allow) {
            return sendUnauthorizedError(res, access.code, access.message);
        }

        try {
            const exists = await env.db.ref(path).exists();
            res.send({ exists });
        }
        catch(err: any) {
            env.debug.error(`Error checking existance of path "/${path}": `, err);
            sendUnexpectedError(res, err);
        }
    });

};

export default addRoute;
