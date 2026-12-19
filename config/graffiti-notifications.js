const db = require("./db");
const { createGraffitiNotifications } = require("../services/graffiti-notifications");

module.exports = createGraffitiNotifications({ db });
