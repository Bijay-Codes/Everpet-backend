import type { Response } from "express";
import pool from "../db/pool.js";
import type { AuthRequest } from "../middleware/require-auth.js";
import { convertToRawPetRows, formatAsRows, isNullorUndefined, isValidInitialData, sendErrorResponse } from "./util-functions.js";
import { createNewPet, formatAsPetData, Pet } from "../models/Pets.js";
import API_CONFIG from '../Configs/api-config.js'
import type { PetData } from "../models/Types/PetTypes.js";
import { SPECIES_CONFIG } from "../Configs/species-config.js";


export function getCreateablePets(_req: AuthRequest, res: Response) {
    try {
        const species = Object.entries(SPECIES_CONFIG).map(([k, v]) => {
            return { name: k, ...v }
        })

        return res.status(200).json({ isSuccess: true, data: species, err: null });
    } catch (err) {
        return sendErrorResponse(res);
    };
};

export async function getMultipleUserPets(req: AuthRequest, res: Response) {
    const { userID } = req;
    const { offset, limit } = req.params;
    if (Array.isArray(offset) || Array.isArray(limit))
        return sendErrorResponse(res, 401, 'The parameters like limit and offset cannot be an array')
    const maxFetchLimit = API_CONFIG.petfetchLimit;
    if (!limit)
        return sendErrorResponse(res, 401, 'Please provide a starting value, offset and limit stating how many pets you want to fetch', `Max limit is ${maxFetchLimit}`);

    const offsetNum = Number(offset);
    const requestedPets = limit;

    const finalLimit = Math.min(Number(requestedPets), Number(maxFetchLimit));
    try {
        const data = await pool.query('SELECT * FROM pets WHERE current_owner_id=$1 ORDER BY created_at LIMIT $2 OFFSET $3', [userID, finalLimit, offsetNum]);
        if (data.rows.length <= 0)
            return sendErrorResponse(res, 404, 'No pets found linked with your account', 'Create an pet to access it');

        const petsToSend = data.rows.map(data => {
            const rawPetObj = formatAsPetData(data);
            const petInstance = new Pet(rawPetObj);
            petInstance.applyTick();

            return petInstance.getFormatedObject();
        });

        const resObj = {
            isSuccess: true,
            data: petsToSend,
            err: null
        }
        return res.status(200).json(resObj);
    } catch (err) {
        return sendErrorResponse(res);
    };
};

export async function getSingleUserPet(req: AuthRequest, res: Response) {
    const userID = req.userID;
    let petId = req.body;

    if (!petId)
        return sendErrorResponse(res, 400, 'Provide the pet id you want to get info on');
    petId = petId.trim();
    if (!petId)
        return sendErrorResponse(res, 400, 'Provide the pet id you want to get info on');

    try {
        const petInfo = await pool.query('SELECT * FROM pets WHERE current_owner_id=$1 AND id=$2', [userID, petId]);
        const usersPet = petInfo.rows[0];
        if (!usersPet)
            return sendErrorResponse(res, 404, 'This pet doesnt exist or not yours');

        const constructorObj: PetData = {
            id: usersPet.id,
            ownerID: usersPet.owner_id,
            name: usersPet.name,
            char: {
                species: usersPet.species,
                lifespan: usersPet.life_span_years,
                diet: usersPet.diet,
                dateOfDeath: usersPet.date_of_death,
                reasonOfDeath: usersPet.reason_of_death,
                sicknessStartedAt: usersPet.sickness_started_at,
                createdAt: usersPet.created_at,
            },
            state: {
                isHungry: usersPet.is_hungry,
                asleep: usersPet.is_asleep,
                isSick: usersPet.is_sick,
                isHealing: usersPet.is_healing,
                isDead: usersPet.is_dead,
            },
            stats: {
                hp: usersPet.hp,
                maxHp: usersPet.max_hp,
                appetite: usersPet.appetite,
                caloriesNeeded: usersPet.calories_needed,
                caloriesConsumed: usersPet.calories_consumed,
                bond: usersPet.bond,
                stress: usersPet.stress,
                daysUnderfed: usersPet.days_underfed,
                sicknessLiftAt: usersPet.sickness_lift_at
            },
            lastTickedAt: usersPet.last_ticked_at
        };

        const petInstance = new Pet(constructorObj);
        petInstance.applyTick();
        const formatedPet = petInstance.getFormatedObject();
        return res.status(200).json({ res: formatedPet });

    } catch (err) {
        return sendErrorResponse(res);
    };
};

export async function postPet(req: AuthRequest, res: Response) {
    const userID = req.userID;
    const { petData } = req.body;

    if (!userID)
        return sendErrorResponse(res, 401, 'Create an account to add a pet to database');
    if (!petData)
        return sendErrorResponse(res, 400, 'Data to create pet not provided');

    if (!isValidInitialData(petData))
        return sendErrorResponse(res, 400, 'Not a valid pet data');

    const newPetData = createNewPet(petData, userID);

    const { columns, placeholders, values } = formatAsRows(newPetData);
    const poolClient = await pool.connect();
    try {
        const userInfo = await pool.query('SELECT username FROM users WHERE id=$1;', [userID]);
        const usernameSnapshot = userInfo.rows[0].username;

        if (userInfo.rows.length <= 0)
            return sendErrorResponse(res, 404, 'No user found with the given id, are you sure you have an account');

        await poolClient.query('BEGIN;');
        const petInfo = await poolClient.query(
            `INSERT INTO pets (${columns}) VALUES (${placeholders}) RETURNING *;`,
            values
        );

        const petID = petInfo.rows[0].id;
        await poolClient.query('INSERT INTO ownership_history (pet_id,user_id,username_snapshot) values($1,$2,$3);', [petID, userID, usernameSnapshot]);


        const formatedPetObject = formatAsPetData(petInfo.rows[0]);

        await poolClient.query('COMMIT;');
        return res.status(201).json({ isSuccess: true, data: formatedPetObject });

    } catch (err) {
        await poolClient.query('ROLLBACK;');
        return sendErrorResponse(res);
    } finally {
        poolClient.release();
    };
};

export async function releasePet(req: AuthRequest, res: Response) {
    const { userID } = req;
    const { petID } = req.body;
    if (!petID)
        return sendErrorResponse(res, 400, 'Attach pet id to request body');

    const poolClient = await pool.connect();

    try {
        await poolClient.query('BEGIN;');
        await poolClient.query('UPDATE pets SET owner_id=null  WHERE id=$1 AND owner_id=$2', [petID, userID]);
        await poolClient.query('UPDATE ownership_history SET abandoned_at=$1 WHERE pet_id=$2 AND user_id=$3;', [new Date, petID, userID]);
        await poolClient.query('COMMIT;');
        return res.status(200).json({ res: 'ok' });
    } catch (err) {
        return sendErrorResponse(res);
    }
};

export async function getStorePets(req: AuthRequest, res: Response) {
    const { offset, limit } = req.params;
    if (Array.isArray(offset) || Array.isArray(limit))
        return sendErrorResponse(res, 401, 'The parameters like limit and offset cannot be an array')

    if (isNullorUndefined(limit ?? ''))
        return sendErrorResponse(res, 401, 'Please provide a starting value, offset and limit stating how many pets you want to fetch', `Max limit is ${API_CONFIG.petfetchLimit}`);

    const finalLimit = Math.min(Number(limit), API_CONFIG.petfetchLimit);

    try {
        const petInfo = await pool.query('SELECT * FROM pets WHERE current_owner_id IS NULL ORDER BY created_at LIMIT $1 OFFSET $2', [finalLimit, offset ?? 0]);
        const petsToSend = petInfo.rows.map(pet => formatAsPetData(pet));
        return res.status(200).json({ isSuccess: true, data: petsToSend });
    } catch {
        sendErrorResponse(res);
    };
};

export async function abandonPet(req: AuthRequest, res: Response) {
    const petId = req.body.petId;
    if (isNullorUndefined(petId))
        return sendErrorResponse(res, 401, 'Please enter pet id of the pet you want to abandon in the request body');

    const userId = req.userID;
    const poolClient = await pool.connect();

    try {
        await poolClient.query('BEGIN;');
        const petInfo = await poolClient.query('SELECT * FROM pets WHERE id=$1 AND current_owner_id=$2 FOR UPDATE;', [petId, userId]);
        if (!petInfo.rowCount) {
            await poolClient.query('ROLLBACK;');
            return sendErrorResponse(res, 404, 'You do not own this pet');
        };
        const rawPetObj = formatAsPetData(petInfo.rows[0]);
        const petInstance = new Pet(rawPetObj);
        petInstance.applyTick();

        const dateTimeNow = new Date();
        await poolClient.query('UPDATE ownership_history SET abandoned_at=$1 WHERE user_id=$2 and pet_id=$3;', [dateTimeNow, userId, petId]);
        await poolClient.query('UPDATE pets SET current_owner_id=null WHERE id=$1 AND current_owner_id=$2;', [petId, userId]);
        await poolClient.query('COMMIT;');

        return res.status(200).json({ isSuccess: true, data: 'done' });
    }
    catch (err) {
        poolClient.query('ROLLBACK;');
        return sendErrorResponse(res);
    } finally {
        poolClient.release();
    };
};

export async function feedPet(req: AuthRequest, res: Response) {
    const { userID } = req;
    const { petId } = req.body;
    if (isNullorUndefined(petId))
        return sendErrorResponse(res, 401, 'Pet id not provided');

    const petOfUser = await pool.query('SELECT * FROM pets WHERE id=$1 AND current_owner_id=$2', [petId, userID]);
    if (petOfUser.rows.length <= 0)
        return sendErrorResponse(res, 404, 'Pet doesnt exist or not owned by you');

    const petInfo = petOfUser.rows[0];
    const formatedAsPetData = formatAsPetData(petInfo);
    const petInstance = new Pet(formatedAsPetData);
    petInstance.applyTick();
    petInstance.feedPet({
        name: 'Grass',
        caloriesProvided: 400,
        dietType: 'carnivore'
    });

    const updatedPetRawObj = convertToRawPetRows(petInstance.getFormatedObject());
    const { columns, placeholders, values } = formatAsRows({ ...updatedPetRawObj });

    try {
        const petUpdated = await pool.query(`UPDATE pets
     SET (${columns}) = ROW(${placeholders})
     WHERE current_owner_id = $${values.length + 1}
       AND id = $${values.length + 2} RETURNING *`,
            [...values, userID, petId]);

        if (petUpdated.rows.length <= 0)
            return sendErrorResponse(res, 404, 'This pet is not owned by you or doesnt exist');

        const petInstance2 = new Pet(formatAsPetData(petUpdated.rows[0]));
        const petDataToSend = petInstance2.getFormatedObject();

        return res.status(200).json({ isSuccess: true, data: petDataToSend, err: null });
    } catch {
        return sendErrorResponse(res);
    };
};

export async function adoptPet(req: AuthRequest, res: Response) {
    const { userID } = req;
    const { petId } = req.body;
    if (isNullorUndefined(petId))
        return sendErrorResponse(res, 401, 'Provide a pet id to adopt it');
    const poolClient = await pool.connect();

    try {
        await poolClient.query('BEGIN;')
        const isUpForAdoption = await
            poolClient.query('SELECT id from pets where id=$1 and current_owner_id is null', [petId]);
        if (isUpForAdoption.rows.length <= 0) {
            await poolClient.query('ROLLBACK;');
            return sendErrorResponse(res, 409, 'This pet is not up for adoption');
        }

        const wasPreviousOwner = await
            poolClient.query('select id from ownership_history where pet_id=$1 and user_id=$2', [petId, userID]);
        if (wasPreviousOwner.rows.length >= 1) {
            await poolClient.query('ROLLBACK;');
            return sendErrorResponse(res, 403, 'Cannot adopt a already abandoned pet by you', 'You can only adopt pets abandoned by other people');
        }

        const userInfo = await
            poolClient.query('SELECT username from users where id=$1', [userID]);
        const usernameSnapshot = userInfo.rows[0].username;

        await poolClient.query('INSERT INTO ownership_history (pet_id,user_id,username_snapshot) VALUES ($1,$2,$3) returning id', [petId, userID, usernameSnapshot]);

        const updatedPet = await
            poolClient.query('UPDATE pets SET current_owner_id=$1 where id=$2 AND current_owner_id is NUll RETURNING *', [userID, petId]);

        if (updatedPet.rows.length === 0) {
            await poolClient.query('ROLLBACK');
            return sendErrorResponse(res, 409, 'The pet was already adopted by an diffrent user before you');
        };

        const formatedAsPetData = formatAsPetData(updatedPet.rows[0]);
        const petInstance = new Pet(formatedAsPetData);
        petInstance.applyTick();

        if (petInstance.checkIsDead()) {
            await poolClient.query('ROLLBACK;');
            return sendErrorResponse(res, 409, 'The pet died before it could be adopted by you');
        }

        const petDataToSend = petInstance.getFormatedObject();

        await poolClient.query('COMMIT;')
        return res.status(200).json({ isSuccess: true, data: petDataToSend, err: null });
    }
    catch {
        await poolClient.query('ROLLBACK');
        return sendErrorResponse(res);
    } finally {
        poolClient.release();
    };
};

export async function playWith(req: AuthRequest, res: Response) {
    const { userID } = req;
    const { petId } = req.body;
    if (isNullorUndefined(petId))
        return sendErrorResponse(res, 401, 'Provide a valid pet id in request body');
    const poolClient = await pool.connect();
    try {
        await poolClient.query('Begin;')
        const petOfUser = await poolClient.query('SELECT * from pets where id=$1 and current_owner_id=$2;', [petId, userID]);
        if (!petOfUser.rows.length)
            sendErrorResponse(res, 404, 'The pet doesnt exist or not owned by you');
        const formatedPetObject = formatAsPetData(petOfUser.rows[0]);
        const petInstance = new Pet(formatedPetObject);
        petInstance.applyTick();
        if (petInstance.checkIsDead())
            return sendErrorResponse(res, 400, 'The pet is already dead');
        petInstance.increaseBond();
        const petDataToSend = petInstance.getFormatedObject();

        const petDataToStore = convertToRawPetRows(petDataToSend);
        const { columns, placeholders, values } = formatAsRows({ ...petDataToStore });

        const petUpdated = await poolClient.query(`UPDATE pets
        SET (${columns}) = ROW(${placeholders})
        WHERE current_owner_id = $${values.length + 1}
        AND id = $${values.length + 2} RETURNING *`,
            [...values, userID, petId]);

        if (!petUpdated.rows.length) {
            await poolClient.query('Rollback;');
            return sendErrorResponse(res, 404, 'The pet could not be updated in database please retry');
        }
        return res.status(200).json({ isSuccess: true, data: petDataToSend, err: null });
    } catch {
        poolClient.query('Rollback');
        return sendErrorResponse(res);
    } finally {
        poolClient.release();
    };
};

export async function healPet(req: AuthRequest, res: Response) {
    const { petId } = req.body;
    const { userID } = req;
    if (isNullorUndefined(petId))
        return sendErrorResponse(res, 400, 'Pet id not provided');

    const poolClient = await pool.connect();

    try {
        await poolClient.query('BEGIN');
        const petsInfo = await
            poolClient.query('Select * from pets where id=$1 AND current_owner_id=$2 AND is_sick=true AND is_healing=false FOR UPDATE', [petId, userID]);
        if (petsInfo.rows.length <= 0) {
            await poolClient.query('ROLLBACK');
            return sendErrorResponse(res, 404, 'That pet may not exist or isnt sick or is already healing', 'Couldnt proceed further');
        };

        const petInstance = new Pet(formatAsPetData(petsInfo.rows[0]));
        petInstance.applyTick();

        const isDead = petInstance.checkIsDead();
        if (!isDead) {
            petInstance.startCureSickness();
        };
        const petDataToSend = petInstance.getFormatedObject();
        const rawPetObj = convertToRawPetRows(petDataToSend);
        const { columns, placeholders, values } = formatAsRows({ ...rawPetObj });

        const petUpdated = await poolClient.query(`UPDATE pets
        SET (${columns}) = ROW(${placeholders})
        WHERE current_owner_id = $${values.length + 1}
        AND id = $${values.length + 2} RETURNING *`,
            [...values, userID, petId]);

        if (isDead) {
            await poolClient.query('COMMIT');
            return sendErrorResponse(res, 409, 'The pet died before we could do anything');
        };

        if (!petUpdated.rows.length) {
            await poolClient.query('Rollback;');
            return sendErrorResponse(res, 404, 'The pet could not be updated in database please retry');
        };

        await poolClient.query('COMMIT');
        return res.status(200).json({ isSuccess: true, data: petDataToSend, err: null });
    } catch {
        await poolClient.query('ROLLBACK');
        return sendErrorResponse(res);
    } finally {
        poolClient.release();
    };
};

export async function getDeadPets(req: AuthRequest, res: Response) {
    const offset = Number(req.params.offset);
    const limit = Number(req.params.limit);

    if (!Number.isInteger(offset) || offset < 0 ||
        !Number.isInteger(limit) || limit < 1 || limit > 50) {
        return res.status(400).json({ error: "offset must be 0 or more, limit must be 1 to 50" });
    }

    try {
        const result = await pool.query(`
            SELECT
                p.name,
                p.species,
                p.date_of_death - p.created_at AS age_at_death,
                p.date_of_death,
                p.reason_of_death,
                COALESCE(cu.username, 'No Owner') AS current_owner,
                array_agg(COALESCE(u.username, oh.username_snapshot) ORDER BY oh.adopted_at) AS all_owners
            FROM pets p
                LEFT JOIN users cu ON p.current_owner_id = cu.id
                LEFT JOIN ownership_history oh ON p.id = oh.pet_id
                LEFT JOIN users u ON u.id = oh.user_id
            WHERE p.is_dead = true
            GROUP BY p.id, cu.username
            ORDER BY p.date_of_death DESC, p.id
            OFFSET $1 LIMIT $2
        `, [offset, limit]);

        return res.status(200).json({
            isSuccess: true,
            data: result.rows,
            err: null
        });

    } catch {
        return sendErrorResponse(res);
    };
};