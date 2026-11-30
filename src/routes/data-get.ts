import { PathInfo, Transport } from 'acebase-core';
import { RouteInitEnvironment, RouteRequest } from '../shared/env';
import { sendUnauthorizedError, sendUnexpectedError } from '../shared/error';

export type RequestQuery = { include?: string; exclude?: string; child_objects?: 'true' | 'false' };
export type RequestBody = null;
export type ResponseBody = Transport.SerializedValue & { exists: boolean };
export type Request = RouteRequest<RequestQuery, RequestBody, ResponseBody>;

export const addRoute = (env: RouteInitEnvironment) => {

    env.router.get(`/data/${env.db.name}/*`, async (req: Request, res) => {
        // Request data
        const path = PathInfo.get(req.path.slice(env.db.name.length + 7)).path;

        // Pre-check read access
        let access = await env.rules.isOperationAllowed(req.user, path, 'get');
        if (!access.allow) {
            return sendUnauthorizedError(res, access.code, access.message);
        }

        // const options: { include?: string[]; exclude?: string[]; child_objects?: boolean } = {};
        const options: Parameters<typeof env.db.api.get>[1] = {};
        if (req.query.include) {
            options.include = req.query.include.split(',');
        }
        if (req.query.exclude) {
            options.exclude = req.query.exclude.split(',');
        }
        if (['true','false'].includes(req.query.child_objects as string)) {
            options.child_objects = req.query.child_objects === 'true';
        }

        if (path === '') {
            // If user has access to the root of database (NOT recommended for others than admin...)
            // Do not return private server data. If the admin user wants access, they should use
            // direct requests on those paths (GET /data/dbname/__auth__), or use reflection

            if (options.include) {
                // Remove all includes for private paths
                options.include = options.include.filter(path => !path.startsWith('__'));
            }
            // Add private paths to exclude
            options.exclude = [...options.exclude || [], '__auth__', '__log__'];
        }

        // Check 'get' access
        access = await env.rules.isOperationAllowed(req.user, path, 'get', { context: req.context, options });
        if (!access.allow) {
            return sendUnauthorizedError(res, access.code, access.message);
        }

        try {
            const { value, context } = await env.db.api.get(path, options);
            if (!env.config.transactions?.log) {
                delete context.acebase_cursor;
            }
            const serialized = Transport.serialize(value);

            res.setHeader('AceBase-Context', JSON.stringify(context));
            res.send({
                exists: value !== null,
                val: serialized.val,
                map: serialized.map,
            });
        }
        catch (err: any) {
            env.debug.error(`Error getting data for path "/${path}": `, err);
            sendUnexpectedError(res, err);
        }
    });

};

export default addRoute;
