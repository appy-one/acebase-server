import { PathInfo } from 'acebase-core';
import adminOnly from '../middleware/admin-only';
import { RouteInitEnvironment, RouteRequest } from '../shared/env';
import { sendError } from '../shared/error';

export type RequestQuery = null;
export type RequestBody = {
    action?: 'set'; // deprecated
    path: string;
    schema: string | Record<string, any>;
    warnOnly?: boolean;
};
export type ResponseBody = { success: true }    // 200
    | { code: 'admin_only'; message: string }   // 403
    | { code: 'unexpected'; message: string };  // 500

export type Request = RouteRequest<RequestQuery, RequestBody, ResponseBody>;

export const addRoute = (env: RouteInitEnvironment) => {

    env.router.post(`/schema/${env.db.name}`, adminOnly(env), async (req: Request, res) => {
        // defines a schema
        let path = '';
        try {
            const data = req.body;
            const { schema, warnOnly = false } = data;
            path = PathInfo.get(data.path).path;
            await env.db.schema.set(path, schema, warnOnly);

            res.contentType('application/json').send({ success: true });
        }
        catch(err: any) {
            env.debug.error(`Error setting schema for path "/${path}": `, err);
            sendError(res, err);
        }
    });

};

export default addRoute;
