import Endpoint from '../endpoint';
import database from '../../database/database';


/**
 * api list_advertisement_performance
 */
class _i7l7YreDSTNH8lOC extends Endpoint {
    constructor() {
        super('i7l7YreDSTNH8lOC');
    }

    /**
     * returns this node's ads as an advertiser, newest first, each with what
     * it did over its lifetime and since a time (requests and clicks logged,
     * paid out), and those last three added up over the ads listed
     * @param app
     * @param req (p0: advertisement_guid_list as JSON (none: every ad), p1:
     *     since in unix seconds (default: a day ago))
     * @param res
     */
    handler(app, req, res) {
        const {p0, p1} = req.query;
        let guids = null;
        try {
            guids = p0 ? JSON.parse(p0) : null;
        }
        catch (e) {
            guids = undefined;
        }
        const since = p1 === undefined || p1 === '' ? Math.floor(Date.now() / 1000) - 86400 : Number(p1);
        if (guids === undefined || (guids !== null && (!Array.isArray(guids) || guids.length > 500 || !guids.every(g => typeof g === 'string'))) || !Number.isInteger(since) || since < 0) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: 'p0<advertisement_guid_list> must be a JSON list of up to 500 guids, p1<since> unix seconds'
            });
        }
        if (guids !== null && guids.length === 0) {
            return res.send({api_status: 'success', since, advertisement_list: [], request_count_since: 0, click_count_since: 0, withdrawal_since: 0});
        }
        database.getRepository('advertiser').listAdvertisementPerformance(guids, since)
                .then(list => res.send({
                    api_status         : 'success',
                    since,
                    advertisement_list : list,
                    request_count_since: list.reduce((n, ad) => n + ad.request_count_since, 0),
                    click_count_since  : list.reduce((n, ad) => n + ad.click_count_since, 0),
                    withdrawal_since   : list.reduce((n, ad) => n + ad.withdrawal_since, 0)
                }))
                .catch(e => res.send({
                    api_status : 'fail',
                    api_message: `unexpected generic api error: (${e})`
                }));
    }
}


export default new _i7l7YreDSTNH8lOC();
