import { SchemaValidationError } from 'acebase';
import { ID, Transport, Api, PathInfo } from 'acebase-core';
import { AccessDeniedResult, AccessRuleValidationError } from '../rules';
import { RouteInitEnvironment, RouteRequest } from '../shared/env';
import { sendBadRequestError, sendError, sendUnauthorizedError, sendUnexpectedError } from '../shared/error';
import { isAdmin } from '../shared/admin';

export const TRANSACTION_TIMEOUT_MS = 10000; // 10s to finish a started transaction

export class DataTransactionError extends Error {
    constructor(public code: 'invalid_serialized_value' | 'wrong_state', message: string) {
        super(message);
    }
}

export type ApiTransactionDetails = {
    id: string;
    value: Transport.SerializedValue;
};
export type StartRequestQuery = null;
export type StartRequestBody = {
    path: string;
};
export type StartResponseBody = ApiTransactionDetails   // 200
    | { code: string, message: string }              // 403
    | { code: 'unexpected', message: string };       // 500
export type StartRequest = RouteRequest<StartRequestQuery, StartRequestBody, StartResponseBody>;

export type FinishRequestQuery = null;
export type FinishRequestBody = ApiTransactionDetails & { path: string };
export type FinishResponseBody = 'done'     // 200
    | { code: string, message: string }     // 400, 403
    | 'transaction not found'               // 410
    | string                                // 500

export type FinishRequest = RouteRequest<FinishRequestQuery, FinishRequestBody, FinishResponseBody>;

type Transaction = {
    id: string;
    state: 'pending' | 'started' | 'finished' | 'timeout';
    started: number;
    path: string;
    context: any;
    finish?: (val?: any) => ReturnType<Api['transaction']>;
    timeout: NodeJS.Timeout
};

export const addRoutes = (env: RouteInitEnvironment) => {

    const _transactions = new Map<string, Transaction>();

    // Start transaction endpoint:
    env.router.post(`/transaction/${env.db.name}/start`, async (req: StartRequest, res) => {
        const data = req.body;

        const LOG_ACTION = 'data.transaction.start';
        const LOG_DETAILS = { ip: req.ip, uid: req.user?.uid ?? null, path: data.path };

        // Pre-check read/write access
        const access = await env.rules.isOperationAllowed(req.user, data.path, 'transact');
        if (!access.allow) {
            env.log.error(LOG_ACTION, 'unauthorized', { ...LOG_DETAILS, rule_code: access.code, rule_path: access.rulePath ?? null }, access.details);
            return sendUnauthorizedError(res, access.code, access.message);
        }

        // Start transaction
        const tx: Transaction = {
            id: ID.generate(),
            state: 'pending',
            started: Date.now(),
            path: PathInfo.get(data.path).path,
            context: req.context,
            finish: undefined,
            timeout: setTimeout(() => {
                tx.state = 'timeout';
                _transactions.delete(tx.id);
                tx.finish?.();  // Finish without value cancels the transaction
                env.log.error(LOG_ACTION, 'timeout', LOG_DETAILS);
            }, TRANSACTION_TIMEOUT_MS),
        };
        _transactions.set(tx.id, tx);

        try {
            env.debug.verbose(`Transaction ${tx.id} starting...`);

            // const ref = db.ref(tx.path);
            const donePromise = env.db.api.transaction(tx.path, async (val) => {
                if (tx.state !== 'pending') {
                    // state is 'timeout', already 'started' or 'finished'
                    env.debug.error(`Transaction ${tx.id} has state "${tx.state}", canceling transaction`);
                    return; // Return undefined to cancel transaction
                }
                tx.state = 'started';
                env.debug.verbose(`Transaction ${tx.id} started with value: `, val);

                const access = await env.rules.isOperationAllowed(req.user, data.path, 'get', { value: val, context: req.context });
                if (!access.allow) {
                    env.log.error(LOG_ACTION, 'unauthorized', { ...LOG_DETAILS, rule_code: access.code, rule_path: access.rulePath ?? null }, access.details);
                    sendUnauthorizedError(res, access.code, access.message);
                    return; // Return undefined to cancel transaction
                }

                const currentValue = Transport.serialize(val);
                const promise = new Promise<any>((resolve) => {
                    tx.finish = (val: any) => {
                        env.debug.verbose(`Transaction ${tx.id} finishing with value: `, val);
                        _transactions.delete(tx.id);
                        tx.state = 'finished';
                        resolve(val);
                        return donePromise;
                    };
                });
                res.send({ id: tx.id, value: currentValue });
                return promise;
            }, { context: tx.context });
        }
        catch (err: any) {
            await tx.finish?.(); // Finish without value to cancel the transaction
            env.debug.error(`failed to start transaction on "${tx.path}":`, err);
            env.log.error(LOG_ACTION, err.code ?? 'unexpected', LOG_DETAILS, typeof err.code === 'undefined' ? err : null);
            sendUnexpectedError(res, err);
        }
    });

    // Finish transaction endpoint:
    env.router.post(`/transaction/${env.db.name}/finish`, async (req: FinishRequest, res) => {
        const data = req.body;
        const LOG_ACTION = 'data.transaction.finish';
        const LOG_DETAILS = { ip: req.ip, uid: req.user?.uid ?? null, path: data.path };

        const tx = _transactions.get(data.id);
        if (!tx || tx.path !== data.path) {
            env.log.error(LOG_ACTION, tx ? 'wrong_path' : 'not_found', { ...LOG_DETAILS, id: data.id, tx_path: tx?.path ?? null });
            res.statusCode = 410; // Gone
            res.send(`transaction not found`);
            return;
        }
        clearTimeout(tx.timeout);
        _transactions.delete(tx.id);

        // Finish transaction
        try {
            if (!tx.finish) {
                env.log.error(LOG_ACTION, 'wrong_state', { ...LOG_DETAILS, id: data.id, tx_path: tx?.path ?? null });
                throw new DataTransactionError('wrong_state', 'Transaction has wrong state, did it timeout before it started?');
            }

            // Check again if a 'write' to this path is allowed by this user
            let access = await env.rules.isOperationAllowed(req.user, tx.path, 'set');
            if (!access.allow) {
                throw new AccessRuleValidationError(access as AccessDeniedResult);
            }

            let cancel = false;
            if (typeof data.value === 'object' && (data.value === null || Object.keys(data.value).length === 0)) {
                // Returning undefined from a transaction callback should cancel the transaction
                // acebase-client (Transport.serialize) serializes value undefined as { val: undefined, map: undefined }, which
                // then is sent to the server as an empty object: {}
                cancel = true;
            }
            else if (typeof data.value?.val === 'undefined' || !['string','object','undefined'].includes(typeof data.value?.map)) {
                throw new DataTransactionError('invalid_serialized_value', 'The sent value is not properly serialized');
            }
            const newValue = cancel ? undefined : Transport.deserialize(data.value);

            if (tx.path === '' && !isAdmin(req.user) && newValue !== null && typeof newValue === 'object') {
                // Non-admin user: remove any private properties from the update object
                Object.keys(newValue).filter(key => key.startsWith('__')).forEach(key => delete newValue[key]);
            }

            // Check if the value to be written is allowed
            access = await env.rules.isOperationAllowed(req.user, tx.path, 'set', { value: newValue, context: tx.context });
            if (!access.allow) {
                throw new AccessRuleValidationError(access as AccessDeniedResult);
            }

            const result = await tx.finish(newValue);

            // NEW: capture cursor and return it in the response context header
            if (!tx.context) { tx.context = {}; }
            tx.context.acebase_cursor = result.cursor;
            res.setHeader('AceBase-Context', JSON.stringify(tx.context));

            res.send('done');
        }
        catch (err: any) {
            tx.finish?.(); // Finish without value cancels the transaction
            if (err instanceof AccessRuleValidationError) {
                const access = err.result;
                env.log.error(LOG_ACTION, 'unauthorized', { ...LOG_DETAILS, rule_code: access.code, rule_path: access.rulePath ?? null }, access.details);
                return sendUnauthorizedError(res, access.code, access.message);
            }
            else if (err instanceof SchemaValidationError) {
                env.log.error(LOG_ACTION, 'schema_validation_failed', { ...LOG_DETAILS, reason: err.reason });
                res.status(422).send({ code: 'schema_validation_failed', message: err.message });
            }
            else if (err instanceof DataTransactionError) {
                env.log.error(LOG_ACTION, err.code, { ...LOG_DETAILS, message: err.message });
                sendBadRequestError(res, err);
            }
            else {
                env.debug.error(`failed to finish transaction on "${tx.path}":`, err);
                env.log.error(LOG_ACTION, 'unexpected', LOG_DETAILS, err);
                sendError(res, err);
            }
        }
    });

};

export default addRoutes;
