/**
 * Modded PlayerBase providing currency management and inventory utilities.
 * 
 * Extends vanilla PlayerBase with:
 * - Item creation helpers that handle quantity/stacking automatically
 * - Ground spawn utilities
 * - Quantity inspection and manipulation
 * - Item type checking and removal
 */
modded class PlayerBase extends ManBase {
		
	/**
	 * Gets the quickbar slot index for a specific entity.
	 * 
	 * @param entity Entity to find in quickbar
	 * @return Quickbar slot index (0-9), or -1 if not in quickbar
	 */
	int GetQuickBarEntityIndex(EntityAI entity){
		return m_QuickBarBase.FindEntityIndex(entity);
	}
	
	/**
	 * Creates items in player inventory with intelligent stacking and overflow handling.
	 * Automatically fills existing partial stacks before creating new items.
	 * If inventory is full, does NOT spawn items on ground.
	 * 
	 * @param itemType Class name of item to create (e.g., "Apple", "Ammo_308Win")
	 * @param amount Number of items to create (for stackables, total quantity)
	 * @return Number of items that could NOT be created (0 = all created successfully)
	 * 
	 * @usage Smart Stacking (splittable items only - Nail, Rag, ammo piles...):
	 * // Player has 1 Nail stack with 50/99 quantity
	 * int leftover = player.UCreateItemInInventory("Nail", 75);
	 * // Result: Fills the stack to 99, creates a new stack with 26
	 * // leftover = 0 (all 75 were added)
	 * // Non-splittable quantity items (Apple, Canteen) always get a fresh item, like vanilla CanBeCombined.
	 * 
	 * @usage Overflow Handling:
	 * int failed = player.UCreateItemInInventory("AK74", 5);
	 * if (failed > 0) {
	 *     Print(failed + " rifles couldn't fit in inventory");
	 *     // Consider using UCreateItemGround() for the remainder
	 * }
	 * 
	 * @note Automatically handles:
	 * - Magazines (fills ammo count)
	 * - Ammunition piles (stacks properly)
	 * - Quantified items (rice, water, etc.)
	 * - Non-stackable items (guns, tools)
	 * - Nested inventory (tries to put items in bags/containers)
	 */
	int UCreateItemInInventory(string itemType, int amount = 1)
	{
		array<EntityAI> itemsArray = new array<EntityAI>;
		this.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, itemsArray);
		string itemTypeLower = itemType;
		itemTypeLower.ToLower();
		ItemBase item;
		Ammunition_Base ammoItem;
		int currentAmount = amount;
		bool hasQuantity = ((UMaxQuantity(itemType) > 0) || UHasQuantity(itemType));
		if (hasQuantity){
			for (int i = 0; i < itemsArray.Count(); i++){
				if (currentAmount <= 0){
					this.UpdateInventoryMenu(); // RPC-Call needed?
					return 0;
				}
				Class.CastTo(item, itemsArray.Get(i));
				string itemPlayerType = "";
				if (item){
					if (item.IsRuined() || item.IsSetForDeletion()){ // a stack URemoveMoney just deleted still enumerates until the engine frees it
						continue;
					}
					itemPlayerType = item.GetType();
					itemPlayerType.ToLower();
					if (itemTypeLower == itemPlayerType && !item.IsFullQuantity() && !item.IsMagazine() && item.IsSplitable()){ // vanilla CanBeCombined: a canteen of gasoline must not be 'topped up' with water
						currentAmount = item.UAddQuantity(currentAmount);
					}
				}

				Class.CastTo(ammoItem, itemsArray.Get(i));
				if (ammoItem){
					if (ammoItem.IsRuined() || ammoItem.IsSetForDeletion()){	
						continue;
					}
					itemPlayerType = ammoItem.GetType();
					itemPlayerType.ToLower();
					if (itemTypeLower == itemPlayerType && ammoItem.IsAmmoPile()){
						currentAmount = ammoItem.UAddQuantity(currentAmount);
					}
				}
			}
		}
		bool stoploop = false;
		int MaxLoop = 5000;
		//any leftover or new stacks
		while (currentAmount > 0 && !stoploop && MaxLoop > 0){
			MaxLoop--;
			EntityAI newEnt = this.GetInventory().CreateInInventory(itemType);
			if (!newEnt){
				stoploop = true; //To stop the loop from running away since it couldn't create an item
				for (int j = 0; j < itemsArray.Count(); j++){
					Class.CastTo(item, itemsArray.Get(j));
					if (item){
						newEnt = item.GetInventory().CreateInInventory(itemType); //CreateEntityInCargo
						if (newEnt){
							stoploop = false; //Item was created so we don't need to stop the loop anymore
							break;
						}
					}
				}
			}

			if (newEnt){
				//Cast failure does NOT mean creation failure - weapons and other non-ItemBase entities still spawn
				ItemBase newItem = ItemBase.Cast(newEnt);
				if (newItem && hasQuantity){
					// USetQuantity handles regular items, magazines and ammo piles
					int beforeAmount = currentAmount;
					currentAmount = newItem.USetQuantity(currentAmount);
					if (currentAmount >= beforeAmount){
						currentAmount--; //item holds no quantity (zero max) - count it as one so the loop terminates
					}
				} else { //It created just one of the item
					currentAmount--;
				}
			}
		}
		return currentAmount;
	}
	
	/**
	 * Spawns items on the ground near the player with proper quantity handling.
	 * Automatically calculates required stacks for quantified items.
	 * 
	 * @param Type Class name of item to spawn
	 * @param Amount Number/quantity of items to spawn
	 * 
	 * @usage Spawn Currency:
	 * player.UCreateItemGround("MoneyRuble100", 5);  // Spawns 5x 100-ruble notes
	 * 
	 * @usage Spawn Ammo:
	 * player.UCreateItemGround("Ammo_308Win", 120);  // Spawns stacks totaling 120 rounds
	 * 
	 * @note Items spawn at ECE_PLACE_ON_SURFACE (on ground at player position)
	 */
	void UCreateItemGround(string Type, int Amount = 1){
		int AmountToSpawn = Amount;
		bool HasQuantity = ((UMaxQuantity(Type) > 0) || UHasQuantity(Type));
		// Loop on progress, not on a stack count derived from varQuantityMax: a splittable stack only
		// holds varStackMax (Nail 99 of 999), so the old bound left most of the amount unspawned.
		// Every pass consumes at least 1 or breaks, so this terminates.
		while (AmountToSpawn > 0){
			Object newObj = g_Game.CreateObjectEx(Type, GetPosition(), ECE_PLACE_ON_SURFACE);
			if (!newObj){
				break; //spawn failed, don't keep trying
			}
			//Cast failure does NOT mean spawn failure - weapons and other non-ItemBase entities still spawn
			ItemBase newItem = ItemBase.Cast(newObj);
			if (newItem && HasQuantity){
				int beforeSpawn = AmountToSpawn;
				AmountToSpawn = newItem.USetQuantity(AmountToSpawn);
				if (AmountToSpawn >= beforeSpawn){
					AmountToSpawn--; //item holds no quantity (zero max) - count it as one so the loop terminates
				}
			} else {
				AmountToSpawn--; //one non-stackable (or non-ItemBase) item spawned
			}
		}
	}
	
	/**
	 * Gets the current quantity of an item, handling both magazines and quantified items.
	 * 
	 * @param money ItemBase to check (name is misleading - works for any item)
	 * @return Current quantity (1 for non-quantified items, ammo count for magazines, quantity for stackables)
	 * 
	 * @usage
	 * ItemBase ammo = ItemBase.Cast(player.GetItemInHands());
	 * int currentAmmo = player.UCurrentQuantity(ammo);  // e.g., 27 rounds
	 */
	int UCurrentQuantity(ItemBase money){
		ItemBase moneyItem = ItemBase.Cast(money);
		if (!moneyItem){
			return false;
		}
		if (moneyItem.IsSetForDeletion()) return 0; // deletion is deferred - a doomed stack holds nothing (every reader and remover routes through here)
		if (UMaxQuantity(moneyItem.GetType()) == 0){
			return 1;
		}
		if ( moneyItem.IsMagazine() ){
			Magazine mag = Magazine.Cast(moneyItem);
			if (mag){
				return mag.GetAmmoCount();
			}
		}
		return moneyItem.GetQuantity();
	}

	/**
	 * Gets the maximum quantity an item type can hold from config.
	 * 
	 * @param Type Item class name to check
	 * @return Maximum quantity (0 if item has no quantity system)
	 * 
	 * @usage
	 * int maxAmmo = player.UMaxQuantity("Ammo_308Win");  // Returns max ammo pile size from config
	 * int maxWater = player.UMaxQuantity("Canteen");  // Returns canteen capacity in ml
	 * int maxGun = player.UMaxQuantity("AK74");  // Returns 0 (no quantity)
	 * 
	 * @note Checks both CFG_MAGAZINESPATH (for ammo) and CFG_VEHICLESPATH varQuantityMax (for items)
	 */
	int UMaxQuantity(string Type)
	{
		if ( g_Game.ConfigIsExisting(  CFG_MAGAZINESPATH  + " " + Type + " count" ) ){
			return g_Game.ConfigGetInt(  CFG_MAGAZINESPATH  + " " + Type + " count" );
		}
		if ( g_Game.ConfigIsExisting(  CFG_VEHICLESPATH + " " + Type + " varQuantityMax" ) ){
			return g_Game.ConfigGetInt( CFG_VEHICLESPATH + " " + Type + " varQuantityMax" );
		}
		return 0;
	}
	
	/**
	 * Sets the quantity/ammo count for an item.
	 * 
	 * @param item ItemBase to modify (name is misleading - works for any quantified item)
	 * @param amount Quantity to set
	 * @return True if the full amount was set, false if item is null or amount exceeded the item's capacity
	 * 
	 * @usage
	 * ItemBase mag = Magazine.Cast(player.GetItemInHands());
	 * if (mag) {
	 *     player.USetMoneyAmount(mag, 30);  // Fill magazine to 30 rounds
	 * }
	 * 
	 * @note Handles both magazines (ServerSetAmmoCount) and quantified items (SetQuantity)
	 */
	bool USetMoneyAmount(ItemBase item, int amount)
	{
		if (!item){
			return false;
		}
		//Delegate to the shared setter which clamps magazines and stacks to their capacity
		return item.USetQuantity(amount) == 0;
	}
	
	/**
	 * Checks if an item type has a quantity system in config.
	 * 
	 * @param type Item class name to check
	 * @return True if item has quantity/ammo count, false otherwise
	 * 
	 * @usage
	 * if (player.UHasQuantity("Rice")) {
	 *     Print("Rice is quantified");  // True - has varQuantityMax
	 * }
	 * if (player.UHasQuantity("Ammo_9x19")) {
	 *     Print("Ammo is quantified");  // True - has magazine count
	 * }
	 * if (player.UHasQuantity("Axe")) {
	 *     Print("Will not print");  // False - no quantity
	 * }
	 * 
	 * @note Checks both CFG_MAGAZINESPATH count and CFG_VEHICLESPATH quantityBar
	 */
	bool UHasQuantity(string type)
	{   
		string path = CFG_MAGAZINESPATH  + " " + type + " count";
	    if (g_Game.ConfigIsExisting(path)){
	     	if (g_Game.ConfigGetInt(path) > 0){
				return true;
			}
		}
	    path = CFG_VEHICLESPATH  + " " + type + " quantityBar";
	    if (g_Game.ConfigIsExisting(path))   {
	        return g_Game.ConfigGetInt(path) == 1;
		}
	
	    return false;
	}
}