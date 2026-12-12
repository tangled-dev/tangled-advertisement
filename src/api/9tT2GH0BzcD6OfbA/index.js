import Endpoint from '../endpoint';
import database from '../../database/database';


/**
 * api list_advertisement_queue
 */
class _9tT2GH0BzcD6OfbA extends Endpoint {
    constructor() {
        super('9tT2GH0BzcD6OfbA');
    }

    /**
     * returns the ads waiting in this node's consumer queue, one row an ad,
     * newest first, with its attributes and the node that placed it. Unlike
     * get_next_consumer_advertisement_render it records no impression and
     * pays nothing: it only shows what is there
     * @param app
     * @param req
     * @param res
     */
    handler(app, req, res) {
        database.getRepository('consumer').listAdvertisementQueue()
                .then(list => res.send({
                    api_status        : 'success',
                    advertisement_list: list
                }))
                .catch(e => res.send({
                    api_status : 'fail',
                    api_message: `unexpected generic api error: (${e})`
                }));
    }
}


export default new _9tT2GH0BzcD6OfbA();
